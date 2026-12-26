/**
 * 迁移、冷启与驱动事务集成测试（VAN-239）。
 *
 * 全部跑在 Node 24 内置真实 `node:sqlite`（`DatabaseSync`）上：
 * 不是 mock，约束、事务、外键、自增序号都是真实 SQLite 行为。
 */
import { describe, expect, it } from 'vitest';

import { readAppMeta, APP_META_KEYS, writeAppMeta } from '../app-meta';
import { bootstrapLocalDatabase } from '../bootstrap';
import { upsertBookPack } from '../book-pack-store';
import {
  DEMO_BOOK_PACK_IDS,
  DEMO_BOOK_PACKS,
  DEMO_BOOK_SEED_VERSION,
  RETIRED_DEMO_BOOK_PACK_IDS,
} from '../demo-packs';
import {
  loadOrStartPracticeSession,
  loadPracticeSessionSnapshot,
  savePracticeDraft,
} from '../practice-store';
import { buildPackFixture } from './fixtures';
import type { SqliteDriver } from '../driver';
import {
  createSqliteMigrationAdapter,
  LOCAL_SQLITE_MIGRATIONS,
  LOCAL_V1_TABLES,
  runLocalMigrations,
} from '../migrations';
import { runSqliteMigrations } from '@glint/core';
import { openNodeSqliteTestDriver, currentPid, loadNodeFs, loadNodeOs } from './node-sqlite-driver';

async function sqliteMasterTables(driver: SqliteDriver): Promise<string[]> {
  const rows = await driver.getAll<{ name: string; type: string }>(
    "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name",
  );
  return rows.map((row) => row.name);
}

async function countRows(driver: SqliteDriver, table: string): Promise<number> {
  const row = await driver.getFirst<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return row?.n ?? 0;
}

async function countRowsWhere(
  driver: SqliteDriver,
  table: string,
  where: string,
  params: readonly (string | number)[],
): Promise<number> {
  const row = await driver.getFirst<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`,
    params,
  );
  return row?.n ?? 0;
}

/** 第 4 本内置示范书《关键对话（原书第2版）》。 */
const GUAN_JIAN_DUI_HUA_ID = 'book-10-guan-jian-dui-hua';

/** 按表统计《关键对话》落库规模（章节 / 段 / 卡 / 题 / 剧本 / 灵感）。 */
async function countGuanJianDuihua(driver: SqliteDriver): Promise<{
  readonly chapters: number;
  readonly paragraphs: number;
  readonly cards: number;
  readonly questions: number;
  readonly roleplayScenarios: number;
  readonly inspirations: number;
}> {
  const paragraphs = await driver.getFirst<{ total: number | null }>(
    'SELECT SUM(paragraph_count) AS total FROM chapters WHERE book_id = ?',
    [GUAN_JIAN_DUI_HUA_ID],
  );
  return {
    chapters: await countRowsWhere(driver, 'chapters', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
    paragraphs: paragraphs?.total ?? 0,
    cards: await countRowsWhere(driver, 'knowledge_cards', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
    questions: await countRowsWhere(driver, 'questions', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
    roleplayScenarios: await countRowsWhere(driver, 'roleplay_scenarios', 'book_id = ?', [
      GUAN_JIAN_DUI_HUA_ID,
    ]),
    inspirations: await countRowsWhere(driver, 'inspirations', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
  };
}

interface ReadingProgressRow {
  readonly book_id: string;
  readonly reset_epoch: number;
  readonly furthest_reset_epoch: number;
  readonly furthest_chapter_index: number;
  readonly furthest_paragraph_index: number;
  readonly resume_reset_epoch: number;
  readonly resume_chapter_index: number;
  readonly resume_paragraph_index: number;
  readonly local_scroll_offset: number;
  readonly updated_at_ms: number;
}

async function readProgressRow(
  driver: SqliteDriver,
  bookId: string,
): Promise<ReadingProgressRow | null> {
  return driver.getFirst<ReadingProgressRow>(
    `SELECT book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
            furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
            resume_paragraph_index, local_scroll_offset, updated_at_ms
       FROM reading_progress WHERE book_id = ?`,
    [bookId],
  );
}

async function expectSchemaVersion(driver: SqliteDriver, expected: number): Promise<void> {
  const row = await driver.getFirst<{ user_version: number }>('PRAGMA user_version;');
  expect(row?.user_version).toBe(expected);
}

describe('V1 迁移：建表 / 幂等 / 降级防护', () => {
  it('空库迁移到 v1，19 张业务表与关键索引全部建好', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const result = await runLocalMigrations(driver);
      expect(result).toEqual({ fromVersion: 0, toVersion: 4, appliedVersions: [1, 2, 3, 4] });
      await expectSchemaVersion(driver, 4);

      const names = await sqliteMasterTables(driver);
      for (const table of LOCAL_V1_TABLES) {
        expect(names, `缺少表 ${table}`).toContain(table);
      }
      expect(names).toContain('idx_chapters_active_index');
      expect(names).toContain('idx_questions_book_archived');
      expect(names).toContain('idx_highlights_book_content_hash');
      expect(names).toContain('idx_sync_outbox_created_at');

      // 部分唯一索引必须真的带 WHERE 条件（归档章可复用章节序号）。
      const indexSql = await driver.getFirst<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE name = 'idx_chapters_active_index'",
      );
      expect(indexSql?.sql).toContain('WHERE archived = 0');
    } finally {
      await driver.close();
    }
  });

  it('重复执行迁移：appliedVersions 为空且零报错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const second = await runLocalMigrations(driver);
      expect(second).toEqual({ fromVersion: 4, toVersion: 4, appliedVersions: [] });
      await expectSchemaVersion(driver, 4);
    } finally {
      await driver.close();
    }
  });

  it('user_version = 99 时拒绝降级并抛错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await driver.exec('PRAGMA user_version = 99;');
      await expect(runLocalMigrations(driver)).rejects.toThrow(/拒绝降级/);
      await expectSchemaVersion(driver, 99);
    } finally {
      await driver.close();
    }
  });

  it('迁移失败（建表语句人为损坏）整条回滚，版本不写', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      // 预置一张同名表，让 V1 的 CREATE TABLE books 失败。
      await driver.exec('CREATE TABLE books (id TEXT PRIMARY KEY NOT NULL);');
      await expect(runLocalMigrations(driver)).rejects.toThrow(/already exists/i);
      await expectSchemaVersion(driver, 0);
      const tables = await sqliteMasterTables(driver);
      // 事务回滚后，V1 其它表不应残留。
      expect(tables).not.toContain('chapters');
      expect(tables).not.toContain('sync_outbox');
    } finally {
      await driver.close();
    }
  });

  it('文件库（非 memory）WAL 真正生效，重复迁移仍幂等', async () => {
    const os = loadNodeOs();
    const nodeFs = loadNodeFs();
    const path = `${os.tmpdir()}/glint-wal-test-${currentPid()}-${Date.now()}.db`;
    let driver: SqliteDriver | null = null;
    try {
      driver = await openNodeSqliteTestDriver(path);
      const mode = await driver.getFirst<{ journal_mode: string }>('PRAGMA journal_mode;');
      expect(mode?.journal_mode.toLowerCase()).toBe('wal');
      const first = await runLocalMigrations(driver);
      expect(first.appliedVersions).toEqual([1, 2, 3, 4]);
      const second = await runLocalMigrations(driver);
      expect(second.appliedVersions).toEqual([]);
    } finally {
      if (driver !== null) {
        await driver.close();
      }
      nodeFs.rmSync(path, { force: true });
      nodeFs.rmSync(`${path}-wal`, { force: true });
      nodeFs.rmSync(`${path}-shm`, { force: true });
    }
  });
});

describe('V2 迁移：持久同步事件账本', () => {
  it('V1 老库平滑升级到 V2：已确认行自动回填 acked，新增列与索引齐备', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      // 先只跑 V1，模拟真实老库。
      await runSqliteMigrations(
        createSqliteMigrationAdapter(driver),
        LOCAL_SQLITE_MIGRATIONS.filter((migration) => migration.version === 1),
      );
      await expectSchemaVersion(driver, 1);

      await driver.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms)
         VALUES ('evt-acked', 'action_checkin', 1, '2026-12-14', 0, '{}', 1000)`,
      );
      await driver.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms)
         VALUES ('evt-local', 'action_checkin', 1, '2026-12-14', 0, '{}', 2000)`,
      );
      await driver.run(
        `INSERT INTO sync_acked_events (client_event_id, acked_seq, scoring_date, received_at_ms)
         VALUES ('evt-acked', 7, '2026-12-14', 1500)`,
      );

      const result = await runLocalMigrations(driver);
      expect(result).toEqual({ fromVersion: 1, toVersion: 4, appliedVersions: [2, 3, 4] });
      await expectSchemaVersion(driver, 4);

      const rows = await driver.getAll<{
        readonly client_event_id: string;
        readonly origin: string;
        readonly delivery_state: string;
      }>(
        'SELECT client_event_id, origin, delivery_state FROM sync_outbox ORDER BY local_seq ASC',
      );
      expect(rows).toEqual([
        { client_event_id: 'evt-acked', origin: 'local', delivery_state: 'acked' },
        { client_event_id: 'evt-local', origin: 'local', delivery_state: 'pending' },
      ]);

      const names = await sqliteMasterTables(driver);
      expect(names).toContain('idx_sync_outbox_delivery');
      expect(names).toContain('idx_daily_reading_reward_event');
      expect(names).toContain('idx_highlight_notes_active_slot');

      // CHECK 约束生效：非法 origin / delivery_state 一律拒绝。
      await expect(
        driver.run(
          `INSERT INTO sync_outbox
             (client_event_id, event_type, schema_version, local_date, historical,
              payload_json, created_at_ms, origin, delivery_state)
           VALUES ('evt-bad', 'action_checkin', 1, '2026-12-14', 0, '{}', 3000, 'bogus', 'pending')`,
        ),
      ).rejects.toThrow(/CHECK/i);
      await expect(
        driver.run(
          `INSERT INTO sync_outbox
             (client_event_id, event_type, schema_version, local_date, historical,
              payload_json, created_at_ms, origin, delivery_state)
           VALUES ('evt-bad-2', 'action_checkin', 1, '2026-12-14', 0, '{}', 3000, 'local', 'bogus')`,
        ),
      ).rejects.toThrow(/CHECK/i);
    } finally {
      await driver.close();
    }
  });

  it('V1 老库存在重复活跃批注 / 重复奖励绑定时也能升级成功（归一不丢正文）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runSqliteMigrations(
        createSqliteMigrationAdapter(driver),
        LOCAL_SQLITE_MIGRATIONS.filter((migration) => migration.version === 1),
      );
      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
         VALUES ('b1', 'txt', 'literary', '书', '作者', 0, 1, 1)`,
      );
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
           detached_to_chapter_summary, is_favorite, shared_to_club, client_event_id,
           created_at_ms, updated_at_ms
         ) VALUES ('h1', 'b1', 0, 0, '引文', 'hash', 0, 1, 0, 'evt', 1, 1)`,
      );
      // 历史脏数据：同一划线同一来源有两条活跃批注（内容都要保留）。
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
         VALUES ('n-old', 'h1', '旧的用户批注', 'user', 1, 1)`,
      );
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
         VALUES ('n-new', 'h1', '新的用户批注', 'user', 2, 5)`,
      );
      // 同一奖励事件挂到两个阅读日。
      await driver.run(
        `INSERT INTO daily_reading_logs
           (local_date, active_seconds, reward_client_event_id, updated_at_ms)
         VALUES ('2026-12-13', 180, 'reward-evt', 10), ('2026-12-14', 180, 'reward-evt', 20)`,
      );

      const result = await runLocalMigrations(driver);
      expect(result).toEqual({ fromVersion: 1, toVersion: 4, appliedVersions: [2, 3, 4] });
      await expectSchemaVersion(driver, 4);

      // 保留「最后更新」的一条，旧行只软删，正文完整保留。
      const notes = await driver.getAll<{
        readonly id: string;
        readonly body: string;
        readonly deleted_at_ms: number | null;
      }>('SELECT id, body, deleted_at_ms FROM highlight_notes ORDER BY id');
      expect(notes).toEqual([
        { id: 'n-new', body: '新的用户批注', deleted_at_ms: null },
        { id: 'n-old', body: '旧的用户批注', deleted_at_ms: 1 },
      ]);

      // 奖励事件只保留「最早绑定」的一处，其余解绑（active_seconds 原样保留）。
      const logs = await driver.getAll<{
        readonly local_date: string;
        readonly active_seconds: number;
        readonly reward_client_event_id: string | null;
      }>(
        'SELECT local_date, active_seconds, reward_client_event_id FROM daily_reading_logs ORDER BY local_date',
      );
      expect(logs).toEqual([
        { local_date: '2026-12-13', active_seconds: 180, reward_client_event_id: 'reward-evt' },
        { local_date: '2026-12-14', active_seconds: 180, reward_client_event_id: null },
      ]);

      // 归一后唯一索引确实生效。
      await expect(
        driver.run(
          `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
           VALUES ('n-dup', 'h1', '再来一条', 'user', 9, 9)`,
        ),
      ).rejects.toThrow(/UNIQUE/i);
    } finally {
      await driver.close();
    }
  });

  it('同一划线的同来源只允许一条活跃批注（双槽位互不冲突）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
         VALUES ('b1', 'txt', 'literary', '书', '作者', 0, 1, 1)`,
      );
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
           detached_to_chapter_summary, is_favorite, shared_to_club, client_event_id,
           created_at_ms, updated_at_ms
         ) VALUES ('h1', 'b1', 0, 0, '引文', 'hash', 0, 1, 0, 'evt', 1, 1)`,
      );
      // user 与 ai_companion 各一条活跃批注：合法。
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
         VALUES ('n1', 'h1', '用户批注', 'user', 1, 1)`,
      );
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
         VALUES ('n2', 'h1', 'AI 批注', 'ai_companion', 2, 2)`,
      );
      // 第二条同来源活跃批注：撞唯一索引。
      await expect(
        driver.run(
          `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
           VALUES ('n3', 'h1', '重复用户批注', 'user', 3, 3)`,
        ),
      ).rejects.toThrow(/UNIQUE/i);
      // 但已软删的旧行不参与唯一约束（保留历史）。
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, deleted_at_ms, created_at_ms, updated_at_ms)
         VALUES ('n4', 'h1', '历史用户批注', 'user', 9, 0, 0)`,
      );
    } finally {
      await driver.close();
    }
  });
});

describe('冷启 bootstrapLocalDatabase：全链路 / 耗时 / 幂等', () => {
  it('空库一次引导：全表 + install id + 1 本内置示范书《关键对话》，耗时 < 3000ms', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.schemaVersion).toBe(4);
      expect(snapshot.seededBookCount).toBe(1);
      expect(snapshot.seedRan).toBe(true);
      expect(snapshot.clientInstallId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(snapshot.elapsedMs).toBeLessThan(3000);

      expect(await countRows(driver, 'books')).toBe(1);
      expect(await countRows(driver, 'chapters')).toBe(13);
      expect(await countRows(driver, 'knowledge_cards')).toBe(4);
      expect(await countRows(driver, 'questions')).toBe(12);
      expect(await countRows(driver, 'inspirations')).toBe(4);
      expect(await countRows(driver, 'roleplay_scenarios')).toBe(2);
      expect(await countRows(driver, 'reading_progress')).toBe(1);

      // 《关键对话》按资产逐项落库：13 章 / 1556 段 / 4 卡 / 12 题 / 2 剧本 / 4 灵感。
      expect(await countGuanJianDuihua(driver)).toEqual({
        chapters: 13,
        paragraphs: 1556,
        cards: 4,
        questions: 12,
        roleplayScenarios: 2,
        inspirations: 4,
      });
      const guanJianBook = await driver.getFirst<{ kind: string; pack_version: number }>(
        'SELECT kind, pack_version FROM books WHERE pack_id = ?',
        [GUAN_JIAN_DUI_HUA_ID],
      );
      expect(guanJianBook).toEqual({ kind: 'methodology', pack_version: 1 });

      // 三种题型都已在 questions 表里。
      const types = await driver.getAll<{ type: string }>(
        'SELECT DISTINCT type FROM questions ORDER BY type',
      );
      expect(types.map((row) => row.type)).toEqual([
        'single_choice',
        'subjective',
        'true_false',
      ]);

      // 题库/卡片/情景全部归属《关键对话》。
      const packs = await driver.getAll<{ pack_id: string }>(
        'SELECT pack_id FROM books ORDER BY pack_id',
      );
      expect(packs.map((row) => row.pack_id)).toEqual([...DEMO_BOOK_PACK_IDS].sort());

      // 同步游标与种子版本已就位。
      const cursor = await driver.getFirst<{ last_server_seq: number }>(
        'SELECT last_server_seq FROM sync_cursor WHERE id = 1',
      );
      expect(cursor?.last_server_seq).toBe(0);
      expect(DEMO_BOOK_SEED_VERSION).toBe('v3');
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v3');
    } finally {
      await driver.close();
    }
  });

  it('二次启动：install id 不变、行数不翻倍、seededBookCount = 0', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const first = await bootstrapLocalDatabase(driver);
      const firstBookRows = await driver.getAll<{ id: string; updated_at_ms: number }>(
        'SELECT id, updated_at_ms FROM books ORDER BY id',
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await bootstrapLocalDatabase(driver);

      expect(second.clientInstallId).toBe(first.clientInstallId);
      expect(second.seededBookCount).toBe(0);
      expect(second.seedRan).toBe(false);
      expect(second.schemaVersion).toBe(4);
      expect(await countRows(driver, 'books')).toBe(1);
      expect(await countRows(driver, 'chapters')).toBe(13);
      expect(await countRows(driver, 'questions')).toBe(12);

      // 快速幂等跳过：books 行连 updated_at_ms 都没被碰。
      const secondBookRows = await driver.getAll<{ id: string; updated_at_ms: number }>(
        'SELECT id, updated_at_ms FROM books ORDER BY id',
      );
      expect(secondBookRows).toEqual(firstBookRows);
    } finally {
      await driver.close();
    }
  });

  it('v2 老设备升级到 v3：清理旧 3 本 demo_pack，保留《关键对话》进度与用户自导书', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      // 模拟 v2 老库：迁移完成 + 旧 3 本合成 demo_pack + 《关键对话》+ 用户自导书 + 种子版本 v2。
      await runLocalMigrations(driver);
      for (const retiredPackId of RETIRED_DEMO_BOOK_PACK_IDS) {
        const result = await upsertBookPack(driver, buildPackFixture(retiredPackId), {
          sourceType: 'demo_pack',
          nowMs: 1000,
        });
        expect(result.action).toBe('inserted');
        await driver.run(
          `INSERT INTO club_peer_highlights_cache
             (pack_id, highlight_id, member_id, display_name, avatar_hue, chapter_index,
              paragraph_index, chapter_content_hash, quote, updated_at_ms)
           VALUES (?, ?, 'peer', '书友', 1, 0, 0, 'hash', '旧书友划线', 1000)`,
          [retiredPackId, `peer-${retiredPackId}`],
        );
        await driver.run(
          `INSERT INTO sync_deferred_book_states
             (server_seq, client_event_id, pack_key, event_type, local_date, historical,
              payload_json, scoring_date, received_at_ms)
           VALUES (?, ?, ?, 'reading_progress_resume', '2026-12-14', 0, '{}', '2026-12-14', 1000)`,
          [100 + RETIRED_DEMO_BOOK_PACK_IDS.indexOf(retiredPackId), `deferred-${retiredPackId}`, retiredPackId],
        );
      }
      const guanJianInsert = await upsertBookPack(driver, DEMO_BOOK_PACKS[0], {
        sourceType: 'demo_pack',
        nowMs: 1000,
      });
      expect(guanJianInsert.action).toBe('inserted');
      // 同时在《关键对话》下留一条书友划线缓存与暂存记录，验证升级不会误删。
      await driver.run(
        `INSERT INTO club_peer_highlights_cache
           (pack_id, highlight_id, member_id, display_name, avatar_hue, chapter_index,
            paragraph_index, chapter_content_hash, quote, updated_at_ms)
         VALUES (?, 'peer-keep', 'peer', '书友', 2, 0, 0, 'hash', '关键对话书友划线', 1000)`,
        [GUAN_JIAN_DUI_HUA_ID],
      );
      // 用户自导书（非 demo_pack），升级清理绝对不能碰。
      const userBook = await upsertBookPack(driver, buildPackFixture('user-imported-book'), {
        sourceType: 'book_pack',
        nowMs: 1000,
      });
      expect(userBook.action).toBe('inserted');
      // 在非下线书（user-imported-book）下留一条暂存记录（须在 upsertBookPack 之后插入，
      // 避免建夹具本身触发 replayDeferredBookStates），验证升级清理不会误删非下线 pack。
      await driver.run(
        `INSERT INTO sync_deferred_book_states
           (server_seq, client_event_id, pack_key, event_type, local_date, historical,
            payload_json, scoring_date, received_at_ms)
         VALUES (200, 'deferred-keep-user', 'user-imported-book', 'reading_progress_resume', '2026-12-14', 0, '{}', '2026-12-14', 1000)`,
      );

      await writeAppMeta(driver, APP_META_KEYS.clientInstallId, 'old-install-id', 1000);
      await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion, 'v2', 1000);

      // 给《关键对话》写入真实阅读进度，升级不能覆盖。
      await driver.run(
        `UPDATE reading_progress
            SET reset_epoch = 4, furthest_reset_epoch = 4,
                furthest_chapter_index = 2, furthest_paragraph_index = 7,
                resume_reset_epoch = 4, resume_chapter_index = 1, resume_paragraph_index = 3,
                local_scroll_offset = 123.5, updated_at_ms = 4321
          WHERE book_id = ?`,
        [GUAN_JIAN_DUI_HUA_ID],
      );
      const keepProgressBefore = await readProgressRow(driver, GUAN_JIAN_DUI_HUA_ID);
      expect(keepProgressBefore?.resume_chapter_index).toBe(1);
      expect(keepProgressBefore?.local_scroll_offset).toBe(123.5);
      const keepBookBefore = await driver.getFirst<{ id: string; updated_at_ms: number }>(
        'SELECT id, updated_at_ms FROM books WHERE id = ?',
        [GUAN_JIAN_DUI_HUA_ID],
      );

      // 构造指向旧示范书的活跃练习快照与主观草稿，验证升级一并清理。
      const retiredBookId = RETIRED_DEMO_BOOK_PACK_IDS[0];
      const activeSession = await loadOrStartPracticeSession(driver, {
        scopeBookId: retiredBookId,
        localDate: '2026-12-14',
        forceNew: true,
        nowMs: 1500,
      });
      expect(activeSession).not.toBeNull();
      await savePracticeDraft(driver, {
        sessionId: activeSession!.snapshot.sessionId,
        bookId: retiredBookId,
        questionId: 'fx-q-3',
        text: '旧示范书未提交草稿',
        nowMs: 1600,
      });
      expect(await loadPracticeSessionSnapshot(driver)).not.toBeNull();
      expect(await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts)).toContain('旧示范书未提交草稿');

      // 冷启：种子版本从 v2 升到 v3，清理旧 3 本，保留《关键对话》与用户自导书。
      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.schemaVersion).toBe(4);
      expect(snapshot.seedRan).toBe(true);
      expect(snapshot.seededBookCount).toBe(0);
      expect(snapshot.clientInstallId).toBe('old-install-id');
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v3');

      const remainingPackIds = (
        await driver.getAll<{ pack_id: string }>('SELECT pack_id FROM books ORDER BY pack_id')
      ).map((row) => row.pack_id);
      expect(remainingPackIds).toEqual([GUAN_JIAN_DUI_HUA_ID, 'user-imported-book'].sort());

      // 旧 3 本的章节、题、卡、进度与书友划线缓存全部被级联/显式清除。
      for (const retiredId of RETIRED_DEMO_BOOK_PACK_IDS) {
        expect(await countRowsWhere(driver, 'books', 'id = ?', [retiredId])).toBe(0);
        expect(await countRowsWhere(driver, 'chapters', 'book_id = ?', [retiredId])).toBe(0);
        expect(await countRowsWhere(driver, 'questions', 'book_id = ?', [retiredId])).toBe(0);
        expect(await countRowsWhere(driver, 'knowledge_cards', 'book_id = ?', [retiredId])).toBe(0);
        expect(await countRowsWhere(driver, 'reading_progress', 'book_id = ?', [retiredId])).toBe(0);
        expect(
          await countRowsWhere(driver, 'club_peer_highlights_cache', 'pack_id = ?', [retiredId]),
        ).toBe(0);
        expect(
          await countRowsWhere(driver, 'sync_deferred_book_states', 'pack_key = ?', [retiredId]),
        ).toBe(0);
      }

      // 指向旧示范书的活跃练习快照与主观题草稿也被清理。
      expect(await loadPracticeSessionSnapshot(driver)).toBeNull();
      const draftsAfter = await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts);
      expect(draftsAfter === null || !draftsAfter.includes('旧示范书未提交草稿')).toBe(true);

      // 《关键对话》及其阅读进度、书友划线缓存原封未动。
      expect(
        await driver.getFirst<{ id: string; updated_at_ms: number }>(
          'SELECT id, updated_at_ms FROM books WHERE id = ?',
          [GUAN_JIAN_DUI_HUA_ID],
        ),
      ).toEqual(keepBookBefore);
      expect(await readProgressRow(driver, GUAN_JIAN_DUI_HUA_ID)).toEqual(keepProgressBefore);
      expect(
        await countRowsWhere(driver, 'club_peer_highlights_cache', 'pack_id = ?', [
          GUAN_JIAN_DUI_HUA_ID,
        ]),
      ).toBe(1);
      expect(
        await countRowsWhere(driver, 'sync_deferred_book_states', 'pack_key = ?', [
          'user-imported-book',
        ]),
      ).toBe(1);
      expect(await countGuanJianDuihua(driver)).toEqual({
        chapters: 13,
        paragraphs: 1556,
        cards: 4,
        questions: 12,
        roleplayScenarios: 2,
        inspirations: 4,
      });

      // 用户自导书原封未动。
      expect(await countRowsWhere(driver, 'books', 'id = ?', ['user-imported-book'])).toBe(1);

      // 升级后再次冷启：种子版本已是最新，完全幂等。
      const second = await bootstrapLocalDatabase(driver);
      expect(second.seedRan).toBe(false);
      expect(second.seededBookCount).toBe(0);
      expect(await countRows(driver, 'books')).toBe(2);
      expect(await countRows(driver, 'reading_progress')).toBe(2);
    } finally {
      await driver.close();
    }
  });

  it('v2 老库已将《关键对话》升至 pack_version=2：冷启升 v3 不降级崩溃，且幂等跳过', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const basePack = DEMO_BOOK_PACKS[0] as Record<string, unknown>;
      const upgradedPack = { ...basePack, packVersion: 2 };
      const inserted = await upsertBookPack(driver, upgradedPack, {
        sourceType: 'demo_pack',
        nowMs: 1000,
      });
      expect(inserted.action).toBe('inserted');
      expect(inserted.packVersion).toBe(2);

      // 同时预置一本旧示范书，确认清理流程仍正常执行。
      const retiredId = RETIRED_DEMO_BOOK_PACK_IDS[0];
      await upsertBookPack(driver, buildPackFixture(retiredId), {
        sourceType: 'demo_pack',
        nowMs: 1000,
      });
      await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion, 'v2', 1000);

      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.seedRan).toBe(true);
      expect(snapshot.seededBookCount).toBe(0);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v3');

      const guanJianRow = await driver.getFirst<{ source_type: string; pack_version: number }>(
        'SELECT source_type, pack_version FROM books WHERE pack_id = ?',
        [GUAN_JIAN_DUI_HUA_ID],
      );
      expect(guanJianRow).toEqual({ source_type: 'demo_pack', pack_version: 2 });
      expect(await countRowsWhere(driver, 'books', 'id = ?', [retiredId])).toBe(0);

      // 二次调用完全幂等。
      const second = await bootstrapLocalDatabase(driver);
      expect(second.seedRan).toBe(false);
      expect(second.seededBookCount).toBe(0);
      const guanJianAfter = await driver.getFirst<{ pack_version: number }>(
        'SELECT pack_version FROM books WHERE pack_id = ?',
        [GUAN_JIAN_DUI_HUA_ID],
      );
      expect(guanJianAfter?.pack_version).toBe(2);
    } finally {
      await driver.close();
    }
  });

  it('v3 升级收窄 sync_deferred_book_states 清理范围：仅清理实际移除的 demo_pack', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const [sameIdUserPack, orphanRetiredPack, realRetiredDemoPack] = RETIRED_DEMO_BOOK_PACK_IDS;

      // 1. 与退休 ID 同名的非 demo_pack 用户导入书包 + deferred 行：必须保留。
      const userSameId = await upsertBookPack(driver, buildPackFixture(sameIdUserPack), {
        sourceType: 'book_pack',
        nowMs: 1000,
      });
      expect(userSameId.action).toBe('inserted');
      await driver.run(
        `INSERT INTO sync_deferred_book_states
           (server_seq, client_event_id, pack_key, event_type, local_date, historical,
            payload_json, scoring_date, received_at_ms)
         VALUES (301, 'deferred-user-same-id', ?, 'reading_progress_resume', '2026-12-14', 0, '{}', '2026-12-14', 1000)`,
        [sameIdUserPack],
      );

      // 2. 本地无 demo_pack 书籍行但有 deferred 行的退休 ID：必须保留。
      await driver.run(
        `INSERT INTO sync_deferred_book_states
           (server_seq, client_event_id, pack_key, event_type, local_date, historical,
            payload_json, scoring_date, received_at_ms)
         VALUES (302, 'deferred-orphan-retired', ?, 'reading_progress_resume', '2026-12-14', 0, '{}', '2026-12-14', 1000)`,
        [orphanRetiredPack],
      );

      // 3. 真正下线的 demo_pack 书包 + deferred 行：必须彻底清理。
      await upsertBookPack(driver, buildPackFixture(realRetiredDemoPack), {
        sourceType: 'demo_pack',
        nowMs: 1000,
      });
      await driver.run(
        `INSERT INTO sync_deferred_book_states
           (server_seq, client_event_id, pack_key, event_type, local_date, historical,
            payload_json, scoring_date, received_at_ms)
         VALUES (303, 'deferred-real-demo', ?, 'reading_progress_resume', '2026-12-14', 0, '{}', '2026-12-14', 1000)`,
        [realRetiredDemoPack],
      );

      await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion, 'v2', 1000);

      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.seedRan).toBe(true);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v3');

      // 同 ID 用户导入书及其 deferred 行原样保留。
      expect(
        await countRowsWhere(driver, 'books', "pack_id = ? AND source_type = 'book_pack'", [sameIdUserPack]),
      ).toBe(1);
      expect(
        await countRowsWhere(driver, 'sync_deferred_book_states', 'pack_key = ?', [sameIdUserPack]),
      ).toBe(1);

      // 无本地 demo_pack 书籍行的 deferred 行原样保留。
      expect(
        await countRowsWhere(driver, 'sync_deferred_book_states', 'pack_key = ?', [orphanRetiredPack]),
      ).toBe(1);

      // 实际被清理的 demo_pack 书包及其 deferred 行已彻底清除。
      expect(await countRowsWhere(driver, 'books', 'pack_id = ?', [realRetiredDemoPack])).toBe(0);
      expect(
        await countRowsWhere(driver, 'sync_deferred_book_states', 'pack_key = ?', [realRetiredDemoPack]),
      ).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('清掉 demo_books_seed_version 重跑：零重复行、零报错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await bootstrapLocalDatabase(driver);
      const before = {
        books: await countRows(driver, 'books'),
        chapters: await countRows(driver, 'chapters'),
        questions: await countRows(driver, 'questions'),
        cards: await countRows(driver, 'knowledge_cards'),
      };
      await driver.run("DELETE FROM app_meta WHERE key = 'demo_books_seed_version'");
      const rerun = await bootstrapLocalDatabase(driver);
      expect(rerun.seedRan).toBe(true);
      // 全部走「同版本同哈希」快速跳过，因此 seededBookCount = 0。
      expect(rerun.seededBookCount).toBe(0);
      expect({
        books: await countRows(driver, 'books'),
        chapters: await countRows(driver, 'chapters'),
        questions: await countRows(driver, 'questions'),
        cards: await countRows(driver, 'knowledge_cards'),
      }).toEqual(before);
    } finally {
      await driver.close();
    }
  });

  it('章节段落与内容哈希入库后与 @glint/core 现算值一致', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await bootstrapLocalDatabase(driver);
      const rows = await driver.getAll<{
        book_id: string;
        id: string;
        paragraphs_json: string;
        paragraph_count: number;
        char_count: number;
        content_hash: string;
      }>('SELECT book_id, id, paragraphs_json, paragraph_count, char_count, content_hash FROM chapters');
      expect(rows.length).toBeGreaterThanOrEqual(9);
      for (const row of rows) {
        const paragraphs = JSON.parse(row.paragraphs_json) as string[];
        expect(row.paragraph_count).toBe(paragraphs.length);
        expect(row.char_count).toBe(
          paragraphs.reduce((total, paragraph) => total + Array.from(paragraph).length, 0),
        );
        expect(row.content_hash).toMatch(/^[0-9a-f]{64}$/);
      }
      const directEvidence = await driver.getFirst<{ n: number }>(
        "SELECT COUNT(*) AS n FROM questions WHERE alignment_status = 'direct'",
      );
      const totalQuestions = await countRows(driver, 'questions');
      expect(directEvidence?.n).toBe(totalQuestions);
    } finally {
      await driver.close();
    }
  });
});
