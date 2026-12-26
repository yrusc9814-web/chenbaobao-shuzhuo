/**
 * T-VAN-318 / AC3 / D03：`normalizePendingOutboxEventsForBook` 单书归一。
 *
 * - pending 行 bookId→packId 归一，`highlight_upsert` 补齐 packId；
 * - 事件元数据（client_event_id / local_date / historical / created_at_ms）原样保留；
 * - ACK 行与非 pending 行绝不被改动；
 * - 协议非法的行跳过不阻塞；bookId===packId 时零操作。
 */
import { describe, expect, it } from 'vitest';

import { runLocalMigrations } from '../migrations';
import { executeAtomicSyncWrite, generateUuidV4 } from '../outbox';
import {
  normalizePendingOutboxEventsForBook,
  purgePendingPrivateOutboxEventsForBook,
} from '../pending-book-events';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const NOW = 1_700_000_000_000;
const LOCAL_DATE = '2026-12-26';

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

interface OutboxRow {
  readonly local_seq: number;
  readonly client_event_id: string;
  readonly event_type: string;
  readonly local_date: string;
  readonly historical: number;
  readonly payload_json: string;
  readonly created_at_ms: number;
  readonly delivery_state: string;
}

async function openFixture(): Promise<NodeDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  return driver;
}

async function insertOutbox(
  driver: NodeDriver,
  input: {
    readonly payload: Record<string, unknown>;
    readonly eventType?: string;
    readonly historical?: boolean;
    readonly deliveryState?: string;
    readonly localDate?: string;
  },
): Promise<string> {
  const clientEventId = generateUuidV4();
  await driver.run(
    `INSERT INTO sync_outbox
       (client_event_id, event_type, schema_version, local_date, historical,
        payload_json, created_at_ms, origin, delivery_state)
     VALUES (?, ?, 2, ?, ?, ?, ?, 'local', ?)`,
    [
      clientEventId,
      input.eventType ?? 'highlight_upsert',
      input.localDate ?? LOCAL_DATE,
      input.historical === true ? 1 : 0,
      JSON.stringify(input.payload),
      NOW,
      input.deliveryState ?? 'pending',
    ],
  );
  return clientEventId;
}

describe('normalizePendingOutboxEventsForBook（AC3 / D03）', () => {
  it('pending 行 bookId→packId 归一，highlight_upsert 补齐 packId，元数据保留', async () => {
    const driver = await openFixture();
    try {
      const clientEventId = await insertOutbox(driver, {
        eventType: 'highlight_upsert',
        payload: {
          highlightId: 'hl-1',
          bookId: 'local-book',
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: '引文',
          chapterContentHash: 'hash-0',
          sharedToClub: true,
        },
        historical: true,
      });

      const result = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result).toEqual({ normalized: 1, skipped: 0 });

      const row = await driver.getFirst<OutboxRow>(
        'SELECT * FROM sync_outbox WHERE client_event_id = ?',
        [clientEventId],
      );
      const payload = JSON.parse(row?.payload_json ?? '{}') as Record<string, unknown>;
      expect(payload.bookId).toBe('pack-a');
      expect(payload.packId).toBe('pack-a');
      // 元数据原样保留。
      expect(row?.client_event_id).toBe(clientEventId);
      expect(row?.local_date).toBe(LOCAL_DATE);
      expect(row?.historical).toBe(1);
      expect(row?.created_at_ms).toBe(NOW);
      expect(row?.delivery_state).toBe('pending');
    } finally {
      await driver.close();
    }
  });

  it('其他事件类型（action_checkin）同样归一 bookId，不触碰 sharedToClub', async () => {
    const driver = await openFixture();
    try {
      const clientEventId = await insertOutbox(driver, {
        eventType: 'action_checkin',
        payload: { bookId: 'local-book', actionId: 'act-1', sharedToClub: true },
      });
      const result = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result.normalized).toBe(1);
      const payload = JSON.parse(
        (await driver.getFirst<OutboxRow>(
          'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
          [clientEventId],
        ))?.payload_json ?? '{}',
      ) as Record<string, unknown>;
      expect(payload.bookId).toBe('pack-a');
      expect(payload.sharedToClub).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('ACK 行与已归一的行绝不被改动；bookId===packId 时零操作', async () => {
    const driver = await openFixture();
    try {
      const ackedId = await insertOutbox(driver, {
        payload: { bookId: 'local-book', actionId: 'act-1' },
        eventType: 'action_checkin',
        deliveryState: 'acked',
      });
      const result = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result.normalized).toBe(0);
      const row = await driver.getFirst<OutboxRow>(
        'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
        [ackedId],
      );
      expect(JSON.parse(row?.payload_json ?? '{}')).toMatchObject({ bookId: 'local-book' });

      const same = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'pack-a', packId: 'pack-a' }),
      );
      expect(same).toEqual({ normalized: 0, skipped: 0 });
    } finally {
      await driver.close();
    }
  });

  it('协议非法的行跳过不阻塞后续行；LIKE 粗筛不误伤其他书', async () => {
    const driver = await openFixture();
    try {
      await insertOutbox(driver, {
        // chapterContentHash 缺失 → highlight_upsert 协议非法。
        payload: { highlightId: 'hl-bad', bookId: 'local-book', chapterIndex: 0, paragraphIndex: 0, quote: 'x' },
      });
      const goodId = await insertOutbox(driver, {
        payload: { bookId: 'local-book', actionId: 'act-2' },
        eventType: 'action_checkin',
      });
      await insertOutbox(driver, {
        payload: { bookId: 'other-book', actionId: 'act-3' },
        eventType: 'action_checkin',
      });
      const result = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result).toEqual({ normalized: 1, skipped: 1 });
      const good = await driver.getFirst<OutboxRow>(
        'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
        [goodId],
      );
      expect(JSON.parse(good?.payload_json ?? '{}')).toMatchObject({ bookId: 'pack-a' });
    } finally {
      await driver.close();
    }
  });

  it('在 executeAtomicSyncWrite 事务上下文内可用（book-delete 的调用形态）', async () => {
    const driver = await openFixture();
    try {
      await insertOutbox(driver, {
        payload: { bookId: 'local-book', actionId: 'act-4' },
        eventType: 'action_checkin',
      });
      const result = await executeAtomicSyncWrite(driver, (context) =>
        normalizePendingOutboxEventsForBook(context.tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result.normalized).toBe(1);
    } finally {
      await driver.close();
    }
  });
});

describe('purgePendingPrivateOutboxEventsForBook（P1-01）', () => {
  it('仅删除该书待推私密划线/进度事件，保留账本事件、acked 行与坏 JSON', async () => {
    const driver = await openFixture();
    try {
      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
         VALUES ('b-local', 'pasted_article', 'literary', '本地书', '作者', 0, ?, ?)`,
        [NOW, NOW],
      );
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
           detached_to_chapter_summary, is_favorite, shared_to_club, client_event_id,
           created_at_ms, updated_at_ms
         ) VALUES
           ('hl-offline', 'b-local', 0, 0, '引文1', 'hash', 0, 0, 0, 'evt-1', ?, ?),
           ('hl-synced', 'b-local', 0, 1, '引文2', 'hash', 0, 0, 0, 'evt-2', ?, ?)`,
        [NOW, NOW, NOW, NOW],
      );

      // 待推：目标书私密事件（应删除）。
      await insertOutbox(driver, {
        eventType: 'highlight_upsert',
        payload: { highlightId: 'hl-offline', bookId: 'b-local', quote: '私密' },
      });
      await insertOutbox(driver, {
        eventType: 'highlight_delete',
        payload: { highlightId: 'hl-offline' },
      });
      await insertOutbox(driver, {
        eventType: 'reading_progress_resume',
        payload: { bookId: 'b-local', chapterIndex: 0, paragraphIndex: 1, resetEpoch: 0 },
      });
      await insertOutbox(driver, {
        eventType: 'reading_progress_furthest',
        payload: { bookId: 'b-local', chapterIndex: 0, paragraphIndex: 1, resetEpoch: 0 },
      });
      await insertOutbox(driver, {
        eventType: 'reading_progress_reset',
        payload: { bookId: 'b-local', resetEpoch: 1 },
      });

      // 已 acked 的划线 + 对应的待推 highlight_delete（应保留删除指令以同步云端）。
      const ackedUpsertId = await insertOutbox(driver, {
        eventType: 'highlight_upsert',
        deliveryState: 'acked',
        payload: { highlightId: 'hl-synced', bookId: 'b-local', quote: '已同步' },
      });
      const syncedDeleteId = await insertOutbox(driver, {
        eventType: 'highlight_delete',
        payload: { highlightId: 'hl-synced' },
      });

      // 坏 JSON 私密事件（应跳过不崩事务）。
      await driver.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms, origin, delivery_state)
         VALUES ('evt-corrupt', 'highlight_upsert', 1, ?, 0, '{bad json', ?, 'local', 'pending')`,
        [LOCAL_DATE, NOW],
      );

      // 积分 / 学习账本事件（全部保留）。
      const ledgerIds = await Promise.all([
        insertOutbox(driver, { eventType: 'quiz_attempt', payload: { bookId: 'b-local', questionId: 'q1' } }),
        insertOutbox(driver, { eventType: 'review_control', payload: { bookId: 'b-local', questionId: 'q1', action: 'pause' } }),
        insertOutbox(driver, { eventType: 'card_progress', payload: { bookId: 'b-local', cardId: 'c1', status: 'understood' } }),
        insertOutbox(driver, { eventType: 'action_checkin', payload: { bookId: 'b-local', actionId: 'a1' } }),
        insertOutbox(driver, { eventType: 'roleplay_completed', payload: { bookId: 'b-local', scenarioId: 's1', turns: 3 } }),
        insertOutbox(driver, { eventType: 'daily_reading', payload: { bookId: 'b-local', activeSeconds: 180 } }),
      ]);

      // 其他书的待推私密事件（应保留）。
      const otherBookEvtId = await insertOutbox(driver, {
        eventType: 'highlight_upsert',
        payload: { highlightId: 'hl-other', bookId: 'b-other', quote: '其他' },
      });

      const emptyResult = await driver.withTransaction((tx) =>
        purgePendingPrivateOutboxEventsForBook(tx, '   '),
      );
      expect(emptyResult).toEqual({ deleted: 0, skipped: 0 });

      const result = await driver.withTransaction((tx) =>
        purgePendingPrivateOutboxEventsForBook(tx, 'b-local'),
      );
      expect(result).toEqual({ deleted: 5, skipped: 1 });

      const remainingIds = (
        await driver.getAll<{ client_event_id: string }>('SELECT client_event_id FROM sync_outbox')
      ).map((row) => row.client_event_id);

      expect(remainingIds).toContain(ackedUpsertId);
      expect(remainingIds).toContain(syncedDeleteId);
      expect(remainingIds).toContain('evt-corrupt');
      expect(remainingIds).toContain(otherBookEvtId);
      for (const id of ledgerIds) {
        expect(remainingIds).toContain(id);
      }
      expect(remainingIds).toHaveLength(1 + 1 + 1 + ledgerIds.length + 1);
    } finally {
      await driver.close();
    }
  });
});
