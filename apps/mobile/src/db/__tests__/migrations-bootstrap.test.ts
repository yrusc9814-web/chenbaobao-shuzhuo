/**
 * 迁移、冷启与驱动事务集成测试（VAN-239）。
 *
 * 全部跑在 Node 24 内置真实 `node:sqlite`（`DatabaseSync`）上：
 * 不是 mock，约束、事务、外键、自增序号都是真实 SQLite 行为。
 */
import { describe, expect, it } from 'vitest';

import { readAppMeta, APP_META_KEYS, dismissDemoPackId, readDismissedDemoPackIds, writeAppMeta } from '../app-meta';
import {
  bootstrapLocalDatabase,
  listDismissedBuiltinDemoPacks,
  restoreBuiltinDemoPacks,
  seedRemainingDemoBooks,
} from '../bootstrap';
import { deleteBookFromLibrary } from '../book-delete';
import { upsertBookPack } from '../book-pack-store';
import {
  DEMO_BOOK_PACK_IDS,
  DEMO_BOOK_SEED_VERSION,
  RETIRED_DEMO_BOOK_PACK_IDS,
  loadDemoBookPack,
  loadPrimaryDemoBookPack,
} from '../demo-packs';
import { upsertParagraphHighlight } from '../highlight-store';
import {
  loadOrStartPracticeSession,
  loadPracticeSessionSnapshot,
  savePracticeDraft,
} from '../practice-store';
import { listLibraryBooks } from '../library-store';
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

/**
 * 构造真实 12 题 v1 形态的《关键对话》旧版夹具。
 *
 * 从 v2 原始 JSON 切片：题 / 卡 / 灵感 / 剧本全部取真实旧 ID；对 q9 / q10
 * 改写题干（contentHash 外部值随意填，权威哈希由解析器现算——题干变了
 * 现算哈希必然与 v2 不同，升级路径会正确标 stale）。
 */
function buildV1GuanJianDuiHuaFixture(): Record<string, unknown> {
  const v2 = loadPrimaryDemoBookPack() as {
    packId: string;
    [key: string]: unknown;
    questions: { id: string; prompt: string; [key: string]: unknown }[];
    knowledgeCards: { id: string; [key: string]: unknown }[];
    inspirations: { id: string; [key: string]: unknown }[];
    roleplayScenarios: { id: string; [key: string]: unknown }[];
  };
  const oldQuestionIds = Array.from({ length: 12 }, (_, index) => {
    const suffix = String(index + 1).padStart(2, '0');
    return `q-gjdjh-${suffix}`;
  });
  const questions = oldQuestionIds.map((id) => {
    const source = v2.questions.find((question) => question.id === id);
    if (source === undefined) {
      throw new Error(`v2 JSON 缺少旧题 ${id}，无法构造 v1 夹具`);
    }
    // 旧版 q9 / q10 题干与 v2 不同：追加旧版差异文案并填一个不同的外部哈希
    // （权威哈希现算后与 v2 版本必然不同 → 升级时这两题标 stale = 1）。
    if (id === 'q-gjdjh-09' || id === 'q-gjdjh-10') {
      return {
        ...source,
        prompt: `${source.prompt}（v1 旧版题干：当时的第一反应是什么？）`,
        contentHash: `v1-legacy-${id}-hash`,
      };
    }
    return { ...source };
  });
  const cardIds = [
    'card-gjdjh-safety',
    'card-gjdjh-contrast',
    'card-gjdjh-thought',
    'card-gjdjh-state',
  ];
  const knowledgeCards = cardIds.map((id) => {
    const source = v2.knowledgeCards.find((card) => card.id === id);
    if (source === undefined) {
      throw new Error(`v2 JSON 缺少旧卡 ${id}，无法构造 v1 夹具`);
    }
    return { ...source };
  });
  const inspirations = Array.from({ length: 4 }, (_, index) => {
    const id = `insp-gjdjh-${String(index + 1).padStart(2, '0')}`;
    const source = v2.inspirations.find((item) => item.id === id);
    if (source === undefined) {
      throw new Error(`v2 JSON 缺少旧灵感 ${id}，无法构造 v1 夹具`);
    }
    return { ...source };
  });
  const roleplayScenarios = Array.from({ length: 2 }, (_, index) => {
    const id = `rp-gjdjh-${String(index + 1).padStart(2, '0')}`;
    const source = v2.roleplayScenarios.find((item) => item.id === id);
    if (source === undefined) {
      throw new Error(`v2 JSON 缺少旧剧本 ${id}，无法构造 v1 夹具`);
    }
    return { ...source };
  });
  return {
    ...v2,
    packVersion: 1,
    questions,
    knowledgeCards,
    inspirations,
    roleplayScenarios,
  };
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
      expect(await countRows(driver, 'knowledge_cards')).toBe(20);
      expect(await countRows(driver, 'questions')).toBe(70);
      expect(await countRows(driver, 'inspirations')).toBe(14);
      expect(await countRows(driver, 'roleplay_scenarios')).toBe(6);
      expect(await countRows(driver, 'reading_progress')).toBe(1);

      // Phase 1 只入库《关键对话》：13 章 / 1556 段 / 20 卡 / 70 题 / 6 剧本 / 14 灵感（packVersion 2）。
      expect(await countGuanJianDuihua(driver)).toEqual({
        chapters: 13,
        paragraphs: 1556,
        cards: 20,
        questions: 70,
        roleplayScenarios: 6,
        inspirations: 14,
      });
      const guanJianBook = await driver.getFirst<{ kind: string; pack_version: number }>(
        'SELECT kind, pack_version FROM books WHERE pack_id = ?',
        [GUAN_JIAN_DUI_HUA_ID],
      );
      expect(guanJianBook).toEqual({ kind: 'methodology', pack_version: 2 });

      // 三种题型都已在 questions 表里。
      const types = await driver.getAll<{ type: string }>(
        'SELECT DISTINCT type FROM questions ORDER BY type',
      );
      expect(types.map((row) => row.type)).toEqual([
        'single_choice',
        'subjective',
        'true_false',
      ]);

      // Phase 1 后 books 只有《关键对话》一行（其余 20 本由 Phase 2 后台入库）。
      const packs = await driver.getAll<{ pack_id: string }>(
        'SELECT pack_id FROM books ORDER BY pack_id',
      );
      expect(packs.map((row) => row.pack_id)).toEqual([GUAN_JIAN_DUI_HUA_ID]);

      // 同步游标与种子版本已就位；Phase 1 基准时间戳已写入。
      const cursor = await driver.getFirst<{ last_server_seq: number }>(
        'SELECT last_server_seq FROM sync_cursor WHERE id = 1',
      );
      expect(cursor?.last_server_seq).toBe(0);
      expect(DEMO_BOOK_SEED_VERSION).toBe('v4');
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v4');
      const baseMsRaw = await readAppMeta(driver, APP_META_KEYS.demoBooksSeedBaseMs);
      expect(baseMsRaw).not.toBeNull();
      expect(Number(baseMsRaw)).toBeGreaterThan(0);
      expect(Number.isSafeInteger(Number(baseMsRaw))).toBe(true);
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
      expect(await countRows(driver, 'questions')).toBe(70);

      // 快速幂等跳过：books 行连 updated_at_ms 都没被碰。
      const secondBookRows = await driver.getAll<{ id: string; updated_at_ms: number }>(
        'SELECT id, updated_at_ms FROM books ORDER BY id',
      );
      expect(secondBookRows).toEqual(firstBookRows);
    } finally {
      await driver.close();
    }
  });

  it('Phase 1 遇到高版本 v99 直接幂等跳过补种：seedRan=false、seededBookCount=0 且版本号保持 v99 不降级', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion, 'v99', 1000);

      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.seedRan).toBe(false);
      expect(snapshot.seededBookCount).toBe(0);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v99');
      expect(await countRows(driver, 'books')).toBe(0);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedBaseMs)).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('v2 老设备升级到 v4：清理旧 3 本 demo_pack，保留《关键对话》进度与用户自导书', async () => {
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
      const guanJianInsert = await upsertBookPack(driver, loadPrimaryDemoBookPack(), {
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

      // 冷启：种子版本从 v2 升到 v4，清理旧 3 本，保留《关键对话》与用户自导书。
      // 既有《关键对话》已是 v2 同版本同哈希，快速跳过，故 seededBookCount = 0。
      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.schemaVersion).toBe(4);
      expect(snapshot.seedRan).toBe(true);
      expect(snapshot.seededBookCount).toBe(0);
      expect(snapshot.clientInstallId).toBe('old-install-id');
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v4');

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
        cards: 20,
        questions: 70,
        roleplayScenarios: 6,
        inspirations: 14,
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

  it('v4 老库已将《关键对话》升至 pack_version=3：冷启升 v4 不降级崩溃，且幂等跳过', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      // 目录期望 packVersion 2；本地已手动升到 3，冷启绝不降级。
      const basePack = loadPrimaryDemoBookPack() as Record<string, unknown>;
      const upgradedPack = { ...basePack, packVersion: 3 };
      const inserted = await upsertBookPack(driver, upgradedPack, {
        sourceType: 'demo_pack',
        nowMs: 1000,
      });
      expect(inserted.action).toBe('inserted');
      expect(inserted.packVersion).toBe(3);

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
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v4');

      const guanJianRow = await driver.getFirst<{ source_type: string; pack_version: number }>(
        'SELECT source_type, pack_version FROM books WHERE pack_id = ?',
        [GUAN_JIAN_DUI_HUA_ID],
      );
      expect(guanJianRow).toEqual({ source_type: 'demo_pack', pack_version: 3 });
      expect(await countRowsWhere(driver, 'books', 'id = ?', [retiredId])).toBe(0);

      // 二次调用完全幂等。
      const second = await bootstrapLocalDatabase(driver);
      expect(second.seedRan).toBe(false);
      expect(second.seededBookCount).toBe(0);
      const guanJianAfter = await driver.getFirst<{ pack_version: number }>(
        'SELECT pack_version FROM books WHERE pack_id = ?',
        [GUAN_JIAN_DUI_HUA_ID],
      );
      expect(guanJianAfter?.pack_version).toBe(3);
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
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v4');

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

describe('V4 全库 21 本：两阶段冷启 / 断点续装 / 离线恢复集成', () => {
  it(
    '空库 Phase 1 + Phase 2 全量入库：黄金顺序、1135 题、catalog 版本写入',
    async () => {
      const driver = await openNodeSqliteTestDriver();
      try {
        const first = await bootstrapLocalDatabase(driver);
        expect(first.seedRan).toBe(true);
        expect(first.seededBookCount).toBe(1);

        const second = await seedRemainingDemoBooks(driver, { yieldBetweenBooks: false });
        expect(second.alreadyComplete).toBe(false);
        expect(second.seededBookCount).toBe(20);

        expect(await countRows(driver, 'books')).toBe(21);
        expect(await countRows(driver, 'questions')).toBe(1135);

        const order = (await listLibraryBooks(driver)).map((book) => book.packId);
        expect(order).toEqual([...DEMO_BOOK_PACK_IDS]);

        expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBe('v4');
      } finally {
        await driver.close();
      }
    },
    30_000,
  );

  it(
    'v3 老设备无损升级 v4：book-10 升 v2、进度划线作答保留、book-21 保持移除、二次幂等 < 10ms',
    async () => {
      const driver = await openNodeSqliteTestDriver();
      try {
        await runLocalMigrations(driver);

        // 预置真实 12 题 v1 形态的旧版《关键对话》（题目/卡片/灵感/剧本取真实旧 ID）。
        const v1Pack = buildV1GuanJianDuiHuaFixture();
        const inserted = await upsertBookPack(driver, v1Pack, {
          sourceType: 'demo_pack',
          nowMs: 1000,
        });
        expect(inserted.action).toBe('inserted');
        expect(inserted.packVersion).toBe(1);
        const guanJianBefore = await driver.getFirst<{ pack_version: number }>(
          'SELECT pack_version FROM books WHERE pack_id = ?',
          [GUAN_JIAN_DUI_HUA_ID],
        );
        expect(guanJianBefore?.pack_version).toBe(1);
        // v1 旧书包恰好 12 题。
        expect(
          await countRowsWhere(driver, 'questions', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
        ).toBe(12);

        // 真实阅读进度（首章内推进到第 3 段）。
        await driver.run(
          `UPDATE reading_progress
              SET reset_epoch = 2, furthest_reset_epoch = 2,
                  furthest_chapter_index = 0, furthest_paragraph_index = 2,
                  resume_reset_epoch = 2, resume_chapter_index = 0, resume_paragraph_index = 1,
                  local_scroll_offset = 88.5, updated_at_ms = 4321
            WHERE book_id = ?`,
          [GUAN_JIAN_DUI_HUA_ID],
        );
        const progressBefore = await readProgressRow(driver, GUAN_JIAN_DUI_HUA_ID);
        expect(progressBefore?.furthest_paragraph_index).toBe(2);

        // 真实划线（首章第一段原文引文，哈希取 chapters 表现值）。
        const chapterRow = await driver.getFirst<{ content_hash: string; paragraphs_json: string }>(
          'SELECT content_hash, paragraphs_json FROM chapters WHERE book_id = ? AND chapter_index = 0',
          [GUAN_JIAN_DUI_HUA_ID],
        );
        expect(chapterRow).not.toBeNull();
        const paragraphs = JSON.parse(chapterRow!.paragraphs_json) as string[];
        expect(paragraphs.length).toBeGreaterThan(0);
        const firstQuote = paragraphs[0];
        if (firstQuote === undefined || firstQuote.trim().length === 0) {
          throw new Error('《关键对话》首章第一段不存在或为空，无法构造划线夹具');
        }
        const highlightResult = await upsertParagraphHighlight(driver, {
          bookId: GUAN_JIAN_DUI_HUA_ID,
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: firstQuote,
          note: '升级前写下的想法',
          localDate: '2026-12-27',
          nowMs: 1500,
        });
        expect(highlightResult.created).toBe(true);
        const highlightCountBefore = await countRowsWhere(driver, 'highlights', 'book_id = ?', [
          GUAN_JIAN_DUI_HUA_ID,
        ]);
        expect(highlightCountBefore).toBe(1);

        // 历史作答：写在真实旧题 ID 上（含升级后会标 stale 的 q9 / q10）。
        const attemptQuestionIds = ['q-gjdjh-09', 'q-gjdjh-10', 'q-gjdjh-01'];
        const questionTypeRows = await driver.getAll<{ id: string; type: string }>(
          `SELECT id, type FROM questions
            WHERE book_id = ? AND id IN ('q-gjdjh-09', 'q-gjdjh-10', 'q-gjdjh-01')`,
          [GUAN_JIAN_DUI_HUA_ID],
        );
        expect(questionTypeRows).toHaveLength(3);
        for (const [index, questionId] of attemptQuestionIds.entries()) {
          const row = questionTypeRows.find((item) => item.id === questionId);
          expect(row).toBeDefined();
          await driver.run(
            `INSERT INTO quiz_attempts
               (client_event_id, local_seq, book_id, question_id, question_type, status,
                is_correct, self_rated_mastered, answered_local_date, created_at_ms)
             VALUES (?, ?, ?, ?, ?, 'graded', 1, 0, '2026-12-27', ?)`,
            [
              `attempt-old-${index}`,
              10 + index,
              GUAN_JIAN_DUI_HUA_ID,
              questionId,
              row!.type,
              1600 + index,
            ],
          );
        }
        const attemptCountBefore = await countRowsWhere(driver, 'quiz_attempts', 'book_id = ?', [
          GUAN_JIAN_DUI_HUA_ID,
        ]);
        expect(attemptCountBefore).toBe(3);

        // 模拟 v3 设备：book-21 已被用户移除 + 种子版本 v3。
        await dismissDemoPackId(driver, 'book-21-xiang-tu-zhong-guo', 1700);
        await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion, 'v3', 1700);
        await writeAppMeta(driver, APP_META_KEYS.clientInstallId, 'old-v3-install-id', 1000);

        // 冷启 Phase 1 + Phase 2。
        const phase1 = await bootstrapLocalDatabase(driver);
        expect(phase1.schemaVersion).toBe(4);
        expect(phase1.clientInstallId).toBe('old-v3-install-id');
        const phase2 = await seedRemainingDemoBooks(driver, { yieldBetweenBooks: false });
        expect(phase2.alreadyComplete).toBe(false);

        // book-10 升到 pack_version 2，活跃题 70 题（归档旧题行保留但不计入活跃）。
        const guanJianAfter = await driver.getFirst<{ pack_version: number }>(
          'SELECT pack_version FROM books WHERE pack_id = ?',
          [GUAN_JIAN_DUI_HUA_ID],
        );
        expect(guanJianAfter?.pack_version).toBe(2);
        expect(
          await countRowsWhere(
            driver,
            'questions',
            'book_id = ? AND archived = 0',
            [GUAN_JIAN_DUI_HUA_ID],
          ),
        ).toBe(70);

        // q9 / q10 题干在 v1 时被改过 → 升级后标 stale = 1，且内容态已更新为 v2。
        const v2Raw = loadPrimaryDemoBookPack() as {
          questions: { id: string; prompt: string }[];
        };
        for (const staleId of ['q-gjdjh-09', 'q-gjdjh-10']) {
          const row = await driver.getFirst<{ prompt: string; stale: number }>(
            'SELECT prompt, stale FROM questions WHERE book_id = ? AND id = ?',
            [GUAN_JIAN_DUI_HUA_ID, staleId],
          );
          expect(row).not.toBeNull();
          expect(row!.stale).toBe(1);
          const v2Prompt = v2Raw.questions.find((question) => question.id === staleId)?.prompt;
          expect(v2Prompt).toBeDefined();
          expect(row!.prompt).toBe(v2Prompt);
          expect(row!.prompt).not.toContain('v1 旧版题干');
        }

        // 进度、划线、历史作答逐项无损保留（作答含 q9/q10 真实旧题 ID 记录）。
        expect(await readProgressRow(driver, GUAN_JIAN_DUI_HUA_ID)).toEqual(progressBefore);
        expect(
          await countRowsWhere(driver, 'highlights', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
        ).toBe(1);
        const attemptsAfter = await driver.getAll<{ question_id: string }>(
          'SELECT question_id FROM quiz_attempts WHERE book_id = ? ORDER BY created_at_ms',
          [GUAN_JIAN_DUI_HUA_ID],
        );
        expect(attemptsAfter.map((row) => row.question_id)).toEqual([
          'q-gjdjh-09',
          'q-gjdjh-10',
          'q-gjdjh-01',
        ]);

        // books 共 20 行：book-21 只在 dismissed 清单中，从未入库（Phase 2 跳过不 load）。
        expect(await countRows(driver, 'books')).toBe(20);
        const activeBookIds = (
          await driver.getAll<{ pack_id: string }>('SELECT pack_id FROM books WHERE archived = 0')
        ).map((row) => row.pack_id);
        expect(activeBookIds).toHaveLength(20);
        expect(activeBookIds).not.toContain('book-21-xiang-tu-zhong-guo');
        const dismissed = await readDismissedDemoPackIds(driver);
        expect(dismissed.has('book-21-xiang-tu-zhong-guo')).toBe(true);

        // 书架顺序 = 目录顺序去掉 book-21。
        const order = (await listLibraryBooks(driver)).map((book) => book.packId);
        expect(order).toEqual(
          [...DEMO_BOOK_PACK_IDS].filter((id) => id !== 'book-21-xiang-tu-zhong-guo'),
        );

        // 二次调用快速幂等：alreadyComplete 且耗时 < 10ms。
        const wallStart = performance.now();
        const rerun = await seedRemainingDemoBooks(driver, { yieldBetweenBooks: false });
        const wallElapsed = performance.now() - wallStart;
        expect(rerun.alreadyComplete).toBe(true);
        expect(rerun.seededBookCount).toBe(0);
        expect(rerun.elapsedMs).toBeLessThan(10);
        expect(wallElapsed).toBeLessThan(10);
      } finally {
        await driver.close();
      }
    },
    30_000,
  );

  it(
    'Phase 2 中途 AbortController 中断后断点续装：补齐 21 本且顺序不变',
    async () => {
      const driver = await openNodeSqliteTestDriver();
      try {
        // Phase 1：入库目录第 0 本《关键对话》。
        const phase1 = await bootstrapLocalDatabase(driver);
        expect(phase1.seededBookCount).toBe(1);

        // Phase 2：第 4 本入库（连同 Phase 1 共 5 本）后中止。
        const controller = new AbortController();
        const firstRun = await seedRemainingDemoBooks(driver, {
          yieldBetweenBooks: true,
          yieldDelayMs: 1,
          signal: controller.signal,
          onBatchCommitted: (progress) => {
            if (progress.seededSoFar >= 4) {
              controller.abort();
            }
          },
        });
        expect(firstRun.alreadyComplete).toBe(false);
        expect(firstRun.seededBookCount).toBe(4);

        // 中断时不提前写 catalog 版本，books 恰为 5 本。
        expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBeNull();
        const booksAfterAbort = await countRows(driver, 'books');
        expect(booksAfterAbort).toBeLessThan(21);
        expect(booksAfterAbort).toBe(5);

        // 断点续装：同步跑完补齐剩余 16 本。
        const resumeRun = await seedRemainingDemoBooks(driver, { yieldBetweenBooks: false });
        expect(resumeRun.alreadyComplete).toBe(false);
        expect(await countRows(driver, 'books')).toBe(21);
        expect(await countRows(driver, 'questions')).toBe(1135);
        expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBe('v4');

        const order = (await listLibraryBooks(driver)).map((book) => book.packId);
        expect(order).toEqual([...DEMO_BOOK_PACK_IDS]);
      } finally {
        await driver.close();
      }
    },
    30_000,
  );

  it(
    'Phase 2 批次通知恰好 5 次（4/8/12/16 done:false + 20 done:true）',
    async () => {
      const driver = await openNodeSqliteTestDriver();
      try {
        const phase1 = await bootstrapLocalDatabase(driver);
        expect(phase1.seededBookCount).toBe(1);

        const events: {
          seededSoFar: number;
          completedIndex: number;
          totalCatalogCount: number;
          done: boolean;
        }[] = [];
        const phase2 = await seedRemainingDemoBooks(driver, {
          yieldBetweenBooks: false,
          onBatchCommitted: (progress) => {
            events.push({ ...progress });
          },
        });
        expect(phase2.seededBookCount).toBe(20);
        expect(events).toHaveLength(5);
        expect(events.slice(0, 4).map((event) => event.done)).toEqual([false, false, false, false]);
        expect(events.slice(0, 4).map((event) => event.seededSoFar)).toEqual([4, 8, 12, 16]);
        expect(events[4]).toMatchObject({ done: true, seededSoFar: 20 });
        for (const event of events) {
          expect(event.totalCatalogCount).toBe(21);
          expect(event.completedIndex).toBeGreaterThanOrEqual(0);
          expect(event.completedIndex).toBeLessThan(21);
        }
        expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBe('v4');
      } finally {
        await driver.close();
      }
    },
    30_000,
  );

  it(
    'Phase 2 并发 TOCTOU：用户中途导入同 packId 书包后，事务内守卫跳过且绝不覆盖用户正文',
    async () => {
      const driver = await openNodeSqliteTestDriver();
      try {
        // Phase 1：只入库《关键对话》。
        const phase1 = await bootstrapLocalDatabase(driver);
        expect(phase1.seededBookCount).toBe(1);

        // Phase 2 慢速让出；第一次 done:false 批次时启动一次用户导入。
        let userImportStarted = false;
        let userImportPromise: Promise<unknown> | null = null;
        const phase2 = await seedRemainingDemoBooks(driver, {
          yieldBetweenBooks: true,
          yieldDelayMs: 2,
          onBatchCommitted: (progress) => {
            if (!userImportStarted && progress.done === false && progress.seededSoFar >= 4) {
              userImportStarted = true;
              const demoPack = loadDemoBookPack('book-21-xiang-tu-zhong-guo') as {
                chapters: { paragraphs: string[]; [key: string]: unknown }[];
                [key: string]: unknown;
              };
              const userPack: Record<string, unknown> = JSON.parse(JSON.stringify(demoPack));
              const firstChapter = (userPack.chapters as { paragraphs: string[] }[])[0];
              if (firstChapter === undefined) {
                throw new Error('book-21 演示包缺少首章，无法构造用户导入夹具');
              }
              firstChapter.paragraphs[0] = `${firstChapter.paragraphs[0]}【用户自导正文】`;
              userImportPromise = upsertBookPack(driver, userPack, {
                sourceType: 'book_pack',
                nowMs: 9000,
              });
            }
          },
        });
        expect(userImportStarted).toBe(true);
        expect(userImportPromise).not.toBeNull();
        await userImportPromise;

        // book-21 被事务内守卫跳过：seeded 19 本。
        expect(phase2.seededBookCount).toBe(19);
        expect(await countRows(driver, 'books')).toBe(21);

        const book21 = await driver.getFirst<{ source_type: string; archived: number }>(
          'SELECT source_type, archived FROM books WHERE pack_id = ?',
          ['book-21-xiang-tu-zhong-guo'],
        );
        expect(book21).toEqual({ source_type: 'book_pack', archived: 0 });

        // 用户正文未被演示包覆盖。
        const chapter = await driver.getFirst<{ paragraphs_json: string }>(
          `SELECT paragraphs_json FROM chapters
            WHERE book_id = 'book-21-xiang-tu-zhong-guo' AND chapter_index = 0`,
        );
        expect(chapter).not.toBeNull();
        const paragraphs = JSON.parse(chapter!.paragraphs_json) as string[];
        expect(paragraphs[0]).toContain('【用户自导正文】');

        expect(await countRows(driver, 'questions')).toBeGreaterThan(0);
        expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBe('v4');
      } finally {
        await driver.close();
      }
    },
    30_000,
  );

  it(
    '离线恢复资格：归档/活跃用户书绝不进白名单，restore 显式请求也被跳过',
    async () => {
      const driver = await openNodeSqliteTestDriver();
      try {
        await runLocalMigrations(driver);

        // 两本「用户导入的同 packId 书」：book-13（后归档）、book-14（保持活跃）。
        for (const [packId, marker] of [
          ['book-13-zhang-kong-tan-hua', '【用户书13正文标记】'],
          ['book-14-fei-bao-li-gou-tong', '【用户书14正文标记】'],
        ] as const) {
          const demoPack = loadDemoBookPack(packId) as {
            chapters: { paragraphs: string[]; [key: string]: unknown }[];
            [key: string]: unknown;
          };
          const userPack: Record<string, unknown> = JSON.parse(JSON.stringify(demoPack));
          const firstChapter = (userPack.chapters as { paragraphs: string[] }[])[0];
          if (firstChapter === undefined) {
            throw new Error(`${packId} 演示包缺少首章，无法构造用户书夹具`);
          }
          firstChapter.paragraphs[0] = `${firstChapter.paragraphs[0]}${marker}`;
          const result = await upsertBookPack(driver, userPack, {
            sourceType: 'book_pack',
            nowMs: 1000,
          });
          expect(result.action).toBe('inserted');
        }

        // 归档 book-13（非 demo_pack → 只归档不 dismissed）。
        const deleted = await deleteBookFromLibrary(driver, {
          bookId: 'book-13-zhang-kong-tan-hua',
          localDate: '2026-12-28',
          nowMs: 5_000,
        });
        expect(deleted.deleted).toBe(true);

        // 两者都不进白名单：book-13 是非 demo 归档冲突，book-14 活跃。
        const dismissedList = await listDismissedBuiltinDemoPacks(driver);
        const dismissedIds = dismissedList.map((item) => item.packId);
        expect(dismissedIds).not.toContain('book-13-zhang-kong-tan-hua');
        expect(dismissedIds).not.toContain('book-14-fei-bao-li-gou-tong');

        // 显式请求恢复活跃用户书 book-14：白名单求交集后为空，绝不写库。
        const restoredActive = await restoreBuiltinDemoPacks(driver, [
          'book-14-fei-bao-li-gou-tong',
        ]);
        expect(restoredActive.restoredCount).toBe(0);
        expect(restoredActive.restoredPackIds).toEqual([]);
        const book14 = await driver.getFirst<{ source_type: string; archived: number }>(
          'SELECT source_type, archived FROM books WHERE pack_id = ?',
          ['book-14-fei-bao-li-gou-tong'],
        );
        expect(book14).toEqual({ source_type: 'book_pack', archived: 0 });
        const book14Chapter = await driver.getFirst<{ paragraphs_json: string }>(
          `SELECT paragraphs_json FROM chapters
            WHERE book_id = 'book-14-fei-bao-li-gou-tong' AND chapter_index = 0`,
        );
        expect((JSON.parse(book14Chapter!.paragraphs_json) as string[])[0]).toContain(
          '【用户书14正文标记】',
        );

        // 显式请求恢复归档用户书 book-13：同样被跳过。
        const restoredArchived = await restoreBuiltinDemoPacks(driver, [
          'book-13-zhang-kong-tan-hua',
        ]);
        expect(restoredArchived.restoredCount).toBe(0);
        expect(restoredArchived.restoredPackIds).toEqual([]);
        const book13 = await driver.getFirst<{ source_type: string; archived: number }>(
          'SELECT source_type, archived FROM books WHERE pack_id = ?',
          ['book-13-zhang-kong-tan-hua'],
        );
        expect(book13).toEqual({ source_type: 'book_pack', archived: 1 });
      } finally {
        await driver.close();
      }
    },
    30_000,
  );

  it(
    '离线恢复高版本容错：v3 归档 demo 书不可恢复，同批移除的低版本书正常恢复',
    async () => {
      const driver = await openNodeSqliteTestDriver();
      try {
        // 全量入库 21 本。
        await bootstrapLocalDatabase(driver);
        const phase2 = await seedRemainingDemoBooks(driver, { yieldBetweenBooks: false });
        expect(phase2.seededBookCount).toBe(20);
        expect(await countRows(driver, 'books')).toBe(21);

        // 把 book-10 手动升到 packVersion 3，然后归档 book-10 与 book-03。
        const basePack = loadPrimaryDemoBookPack() as Record<string, unknown>;
        const v3Pack = { ...basePack, packVersion: 3 };
        const upgraded = await upsertBookPack(driver, v3Pack, {
          sourceType: 'demo_pack',
          nowMs: 2000,
        });
        expect(upgraded.action).toBe('upgraded');
        for (const packId of ['book-10-guan-jian-dui-hua', 'book-03-wu-he-zhi-zhong']) {
          const deleted = await deleteBookFromLibrary(driver, {
            bookId: packId,
            localDate: '2026-12-28',
            nowMs: 5_000,
          });
          expect(deleted.deleted).toBe(true);
        }

        // 白名单：book-10 因高版本归档被排除；book-03 正常可恢复。
        const dismissedList = await listDismissedBuiltinDemoPacks(driver);
        expect(dismissedList.map((item) => item.packId)).toEqual(['book-03-wu-he-zhi-zhong']);

        // 恢复：只恢复 book-03，绝不降级 book-10。
        const restored = await restoreBuiltinDemoPacks(driver);
        expect(restored.restoredCount).toBe(1);
        expect(restored.restoredPackIds).toEqual(['book-03-wu-he-zhi-zhong']);

        const book03 = await driver.getFirst<{ archived: number; pack_version: number }>(
          'SELECT archived, pack_version FROM books WHERE pack_id = ?',
          ['book-03-wu-he-zhi-zhong'],
        );
        expect(book03).toEqual({ archived: 0, pack_version: 1 });
        const book10 = await driver.getFirst<{
          archived: number;
          pack_version: number;
          source_type: string;
        }>(
          'SELECT archived, pack_version, source_type FROM books WHERE pack_id = ?',
          ['book-10-guan-jian-dui-hua'],
        );
        expect(book10).toEqual({ archived: 1, pack_version: 3, source_type: 'demo_pack' });

        // 恢复后白名单为空（book-03 已复活，book-10 仍被高版本条件挡住）。
        expect(await listDismissedBuiltinDemoPacks(driver)).toEqual([]);
      } finally {
        await driver.close();
      }
    },
    30_000,
  );
});

describe('N03-R2：目录版本比较与异常中止批次补发', () => {
  it('已存 catalog 版本高于当前（v5）时幂等快速返回：不触发 onStarted、不读书、不降级覆写版本号', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await writeAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion, 'v5', 1_000);
      let startedCalls = 0;
      let batchCalls = 0;
      const result = await seedRemainingDemoBooks(driver, {
        yieldBetweenBooks: false,
        onStarted: () => {
          startedCalls += 1;
        },
        onBatchCommitted: () => {
          batchCalls += 1;
        },
      });
      expect(result.alreadyComplete).toBe(true);
      expect(result.seededBookCount).toBe(0);
      expect(startedCalls).toBe(0);
      expect(batchCalls).toBe(0);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBe('v5');
      expect(await countRows(driver, 'books')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('Phase 2 入库 1 本后中途抛错：finally 补发未通知的批次回调且不写 catalog 版本', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const phase1 = await bootstrapLocalDatabase(driver);
      expect(phase1.seededBookCount).toBe(1);

      let failArmed = true;
      const flakyDriver: SqliteDriver = {
        exec: (sql) => driver.exec(sql),
        run: (sql, params) => driver.run(sql, params),
        getFirst: (sql, params) => driver.getFirst(sql, params),
        getAll: (sql, params) => driver.getAll(sql, params),
        withTransaction: async (work) => {
          if (failArmed) {
            const row = await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM books');
            if ((row?.n ?? 0) >= 2) {
              failArmed = false;
              throw new Error('模拟后台补种中断');
            }
          }
          return driver.withTransaction(work);
        },
        withSavepoint: (work) => driver.withSavepoint(work),
        close: () => driver.close(),
      };

      const events: Array<{
        readonly seededSoFar: number;
        readonly completedIndex: number;
        readonly totalCatalogCount: number;
        readonly done: boolean;
      }> = [];
      await expect(
        seedRemainingDemoBooks(flakyDriver, {
          yieldBetweenBooks: false,
          onBatchCommitted: (progress) => {
            events.push({ ...progress });
          },
        }),
      ).rejects.toThrow('模拟后台补种中断');

      // 已入库 1 本（未达 4 本常规批次），异常收尾必须补发一次批次回调，绝不漏刷书架。
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        seededSoFar: 1,
        totalCatalogCount: 21,
        done: false,
      });
      expect(await countRows(driver, 'books')).toBe(2);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBeNull();
    } finally {
      await driver.close();
    }
  }, 30_000);
});
