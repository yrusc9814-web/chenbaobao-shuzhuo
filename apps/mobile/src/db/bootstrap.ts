/**
 * 冷启本地数据库静默引导（VAN-239）。
 *
 * 顺序固定：
 * 1. `runLocalMigrations`：WAL 库建表到最新 schema（幂等）；
 * 2. `ensureClientInstallId` + `ensureSyncCursorInitialized`：本机身份与游标；
 * 3. 检查 `app_meta.demo_books_seed_version`：不等于当前种子版本才导入
 *    未被本机移除的示范书包，清理已下线的旧示范书（仅 `source_type = 'demo_pack'`），
 *    最后写种子版本。清掉种子标记重跑也不会重复行，
 *    因为 `upsertBookPack` 本身幂等（同版本同哈希走快速跳过）。
 *
 * 整个流程不读系统时钟以外的外部资源，也不阻塞 UI：调用方在
 * `useEffect` 里 fire-and-forget，错误捕获后只记录诊断快照。
 */
import type { SqliteDriver } from './driver';
import {
  APP_META_KEYS,
  ensureClientInstallId,
  ensureSyncCursorInitialized,
  readAppMeta,
  readDismissedDemoPackIds,
  writeAppMeta,
} from './app-meta';
import { upsertBookPack } from './book-pack-store';
import { runLocalMigrations } from './migrations';
import {
  DEMO_BOOK_PACKS,
  DEMO_BOOK_SEED_VERSION,
  RETIRED_DEMO_BOOK_PACK_IDS,
} from './demo-packs';
import {
  clearDrillSessionForBook,
  clearPracticeStateForBookInTransaction,
} from './practice-store';

/** 冷启引导诊断快照。 */
export interface BootstrapSnapshot {
  /** 迁移后的 schema 版本（PRAGMA user_version）。 */
  readonly schemaVersion: number;
  /** 本机安装 id（持久复用，卸载重装才变化）。 */
  readonly clientInstallId: string;
  /** 本次实际新导入 / 升级的书包数（幂等重放时为 0）。 */
  readonly seededBookCount: number;
  /** 从进入函数到返回快照的耗时（ms）。 */
  readonly elapsedMs: number;
  /** 本次是否重新执行了示范书包种子流程。 */
  readonly seedRan: boolean;
}

/** 冷启引导结果（成功快照或失败快照）。 */
export type BootstrapResult =
  | { readonly ok: true; readonly snapshot: BootstrapSnapshot }
  | { readonly ok: false; readonly error: string; readonly elapsedMs: number };

/**
 * 执行冷启引导。
 *
 * 幂等：重复调用只会补缺口，绝不重复插入书包、章节、题目。
 */
export async function bootstrapLocalDatabase(driver: SqliteDriver): Promise<BootstrapSnapshot> {
  const startedAt = Date.now();
  const migration = await runLocalMigrations(driver);
  const clientInstallId = await ensureClientInstallId(driver);
  await ensureSyncCursorInitialized(driver);

  let seededBookCount = 0;
  let seedRan = false;
  const seedVersion = await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion);
  if (seedVersion !== DEMO_BOOK_SEED_VERSION) {
    seedRan = true;
    const dismissedPackIds = await readDismissedDemoPackIds(driver);
    for (const pack of DEMO_BOOK_PACKS) {
      const packId =
        typeof pack === 'object' && pack !== null && 'packId' in pack &&
        typeof pack.packId === 'string'
          ? pack.packId
          : null;
      const incomingPackVersion =
        typeof pack === 'object' && pack !== null && 'packVersion' in pack &&
        typeof pack.packVersion === 'number'
          ? pack.packVersion
          : null;
      if (packId !== null) {
        if (dismissedPackIds.has(packId)) {
          continue;
        }
        const existing = await driver.getFirst<{
          id: string;
          source_type: string;
          pack_version: number | null;
        }>(
          'SELECT id, source_type, pack_version FROM books WHERE pack_id = ?',
          [packId],
        );
        if (
          existing !== null &&
          (existing.source_type !== 'demo_pack' ||
            (typeof incomingPackVersion === 'number' &&
              existing.pack_version !== null &&
              existing.pack_version > incomingPackVersion))
        ) {
          continue;
        }
      }
      const result = await upsertBookPack(driver, pack, {
        sourceType: 'demo_pack',
        nowMs: Date.now(),
      });
      if (result.action !== 'unchanged') {
        seededBookCount += 1;
      }
    }
    const deletedBookIds: string[] = [];
    const cleanupNowMs = Date.now();
    await driver.withTransaction(async (tx) => {
      if (RETIRED_DEMO_BOOK_PACK_IDS.length > 0) {
        const placeholders = RETIRED_DEMO_BOOK_PACK_IDS.map(() => '?').join(', ');
        const retiredRows = await tx.getAll<{ id: string; pack_id: string }>(
          `SELECT id, pack_id FROM books
            WHERE pack_id IN (${placeholders}) AND source_type = 'demo_pack'`,
          RETIRED_DEMO_BOOK_PACK_IDS,
        );
        for (const row of retiredRows) {
          await tx.run('DELETE FROM sync_deferred_book_states WHERE pack_key = ?', [row.pack_id]);
          await tx.run('DELETE FROM club_peer_highlights_cache WHERE pack_id = ?', [row.pack_id]);
          await clearPracticeStateForBookInTransaction(tx, row.id, cleanupNowMs);
          await tx.run('DELETE FROM books WHERE id = ?', [row.id]);
          deletedBookIds.push(row.id);
        }
      }
      await writeAppMeta(tx, APP_META_KEYS.demoBooksSeedVersion, DEMO_BOOK_SEED_VERSION, cleanupNowMs);
    });
    for (const bookId of deletedBookIds) {
      clearDrillSessionForBook(driver, bookId);
    }
  }

  const elapsedMs = Math.max(0, Date.now() - startedAt);
  return {
    schemaVersion: migration.toVersion,
    clientInstallId,
    seededBookCount,
    elapsedMs,
    seedRan,
  };
}

/** 安全引导：把任何异常收敛成失败快照，绝不向 UI 抛错。 */
export async function bootstrapLocalDatabaseSafe(driver: SqliteDriver): Promise<BootstrapResult> {
  const startedAt = Date.now();
  try {
    const snapshot = await bootstrapLocalDatabase(driver);
    return { ok: true, snapshot };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  }
}
