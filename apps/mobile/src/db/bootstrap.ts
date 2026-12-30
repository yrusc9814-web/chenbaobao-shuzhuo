/**
 * 冷启本地数据库静默引导（VAN-239 / T-VAN-373）。
 *
 * 两阶段渐进式冷启入库：
 * - **Phase 1**（`bootstrapLocalDatabase`，同步关键路径 < 300ms）：迁移 → install id
 *   → 同步游标后，只加载并入库目录第 0 本《关键对话》，并清理已下线的旧示范书
 *   （仅 `source_type = 'demo_pack'`），随后写 `demo_books_seed_version`。
 * - **Phase 2**（`seedRemainingDemoBooks`，后台非阻塞分片入库）：由 `init.ts` 在
 *   初始化成功后的下一事件循环 tick 启动，逐本核验目录 0..20，需要安装 / 升级时
 *   才 `entry.load()`，每本之间让出时间片（默认 16ms），不阻塞 UI；每 4 本及全部
 *   完成时触发 `onBatchCommitted`。完成后写 `demo_books_catalog_seed_version`，
 *   再次调用直接幂等返回。中断（abort）不写版本号，下次冷启可断点续装。
 *
 * 纯离线恢复（Step 5）：
 * - `listDismissedBuiltinDemoPacks`：列出「本机已移除（dismissed）或已归档、且
 *   不存在活跃副本」的内置示范书，绝不把 Phase 2 尚未入库的书误报为已移除；
 * - `restoreBuiltinDemoPacks`：按目录懒加载重新入库（`clearDemoDismissal: true`
 *   自动清空 `dismissed_demo_pack_ids`），全程零网络。
 *
 * 幂等红线：清掉种子标记重跑也不会重复行，因为 `upsertBookPack` 本身幂等
 * （同版本同哈希走快速跳过）；绝不覆盖用户自导书、绝不把高版本降级。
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
  DEMO_BOOK_CATALOG,
  DEMO_BOOK_SEED_VERSION,
  RETIRED_DEMO_BOOK_PACK_IDS,
  loadDemoBookPack,
  type DemoBookPackId,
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

/** Phase 2 后台分片入库的可选参数。 */
export interface RemainingDemoSeedOptions {
  /** 每入库一本后是否向事件循环让出时间片（默认 true；测试可传 false 同步跑完）。 */
  readonly yieldBetweenBooks?: boolean;
  /** 让出时长（默认 16ms）。 */
  readonly yieldDelayMs?: number;
  /** 取消信号（驱动关闭或测试清理时立即中止，绝不往已关连接写数据）。 */
  readonly signal?: AbortSignal;
  /** 确认需要真正开始补种时回调（已通过「已完成」快速返回检查之后才调用）。 */
  readonly onStarted?: () => void;
  /** 分批进度回调（每 4 本及全部完成时触发，供书房/今日页无感实时刷新）。 */
  readonly onBatchCommitted?: (progress: {
    readonly seededSoFar: number;
    readonly completedIndex: number;
    readonly totalCatalogCount: number;
    readonly done: boolean;
  }) => void;
}

/** Phase 2 后台分片入库的结果快照。 */
export interface RemainingDemoSeedSnapshot {
  readonly alreadyComplete: boolean;
  readonly seededBookCount: number;
  readonly skippedCount: number;
  readonly elapsedMs: number;
}

/** 已移除（不可见）的内置示范书条目。 */
export interface DismissedBuiltinDemoPack {
  readonly packId: DemoBookPackId;
  /** 书名（来自静态目录，供按本勾选找回展示）。 */
  readonly title: string;
  /** 作者（来自静态目录，供按本勾选找回展示）。 */
  readonly author: string;
  readonly expectedPackVersion: number;
}

/** 纯离线恢复内置示范书包的结果。 */
export interface RestoredBuiltinDemoPacksResult {
  readonly restoredCount: number;
  readonly restoredPackIds: readonly DemoBookPackId[];
}

/** `books` 表中按 `pack_id` 聚合的最小快照（Phase 2 / 恢复判定用）。 */
interface ExistingPackBookRow {
  readonly id: string;
  readonly pack_id: string;
  readonly source_type: string;
  readonly pack_version: number | null;
  readonly updated_at_ms: number;
  readonly archived: number;
}

/**
 * 解析 app_meta 里的正整数；非法 / 缺失 / 非正数返回 null。
 * 只认十进制整数字符串，绝不把 `Number('')` 之类的隐式转换当成功。
 */
function parsePositiveIntMs(raw: string | null): number | null {
  if (raw === null || raw.length === 0) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * 解析 `v<n>` 形式的目录种子版本号；非法 / 缺失返回 null。
 * 用于比较已存版本是否 >= 当前目录版本（高版本老设备绝不降级覆写）。
 */
export function parseDemoBookSeedVersion(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const match = /^v(\d+)$/.exec(raw.trim());
  if (match === null) {
    return null;
  }
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * 执行冷启引导（Phase 1：同步极速关键路径）。
 *
 * 只加载目录第 0 本《关键对话》；其余 20 本交给 Phase 2 后台分片入库。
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
  const storedSeedVersion = parseDemoBookSeedVersion(seedVersion);
  const currentSeedVersion = parseDemoBookSeedVersion(DEMO_BOOK_SEED_VERSION);
  if (
    storedSeedVersion === null ||
    currentSeedVersion === null ||
    storedSeedVersion < currentSeedVersion
  ) {
    seedRan = true;
    const baseSeedMs = Date.now();
    await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedBaseMs, String(baseSeedMs), baseSeedMs);
    const dismissedPackIds = await readDismissedDemoPackIds(driver);

    // 只加载目录第 0 本《关键对话》，绝不读取其余 20 本 JSON。
    const entry = DEMO_BOOK_CATALOG[0];
    if (entry === undefined) {
      throw new Error('DEMO_BOOK_CATALOG 为空，无法执行 Phase 1 主推示范书种子');
    }
    if (!dismissedPackIds.has(entry.packId)) {
      const existing = await driver.getFirst<{
        id: string;
        source_type: string;
        pack_version: number | null;
        updated_at_ms: number;
        archived: number;
      }>(
        'SELECT id, source_type, pack_version, updated_at_ms, archived FROM books WHERE pack_id = ?',
        [entry.packId],
      );
      const blocked =
        existing !== null &&
        (existing.source_type !== 'demo_pack' ||
          existing.archived === 1 ||
          (existing.pack_version !== null && existing.pack_version > entry.expectedPackVersion));
      if (existing === null || !blocked) {
        const rawPack = entry.load();
        const result = await upsertBookPack(driver, rawPack, {
          sourceType: 'demo_pack',
          builtinWriteMode: 'auto_seed',
          preserveNewerUpdatedAtMs: true,
          nowMs: baseSeedMs,
        });
        if (result.action !== 'unchanged') {
          seededBookCount += 1;
        }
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

/* ------------------------------------------------------------------ */
/* Phase 2：后台非阻塞分片入库                                          */
/* ------------------------------------------------------------------ */

/** 查询本地已有 demo 书映射；同 `pack_id` 多行优先保留活跃（`archived = 0`）行。 */
async function readExistingPackBookMap(
  driver: SqliteDriver,
): Promise<Map<string, ExistingPackBookRow>> {
  const rows = await driver.getAll<ExistingPackBookRow>(
    `SELECT id, pack_id, source_type, pack_version, updated_at_ms, archived
       FROM books
      WHERE pack_id IS NOT NULL`,
  );
  const map = new Map<string, ExistingPackBookRow>();
  for (const row of rows) {
    const existing = map.get(row.pack_id);
    if (existing === undefined || (existing.archived !== 0 && row.archived === 0)) {
      map.set(row.pack_id, row);
    }
  }
  return map;
}

/**
 * 后台非阻塞分片入库目录 1..20（Phase 2）。
 *
 * - 已完成（`demo_books_catalog_seed_version` 已是当前版本）时不调用任何
 *   `entry.load()`，直接幂等返回；
 * - 每本入库之间默认让出 16ms 时间片，绝不阻塞 UI；
 * - abort 时立即返回且不写 catalog 版本，下次冷启断点续装；
 * - 每入库 4 本及全部完成时触发 `onBatchCommitted`（回调异常被吞掉，
 *   绝不让 UI 监听器异常中断后台种子）。
 */
export async function seedRemainingDemoBooks(
  driver: SqliteDriver,
  options: RemainingDemoSeedOptions = {},
): Promise<RemainingDemoSeedSnapshot> {
  const startedAt = Date.now();

  const catalogVersion = await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion);
  const storedVersion = parseDemoBookSeedVersion(catalogVersion);
  const currentVersion = parseDemoBookSeedVersion(DEMO_BOOK_SEED_VERSION);
  if (
    storedVersion !== null &&
    currentVersion !== null &&
    storedVersion >= currentVersion
  ) {
    // N03-R2 幂等快速路径：已存版本 >= 当前目录版本（含未来高版本）时直接返回，
    // 不读任何 JSON、不做任何 DB 写入、不触发 onStarted，也绝不降级覆写版本号。
    return {
      alreadyComplete: true,
      seededBookCount: 0,
      skippedCount: 0,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  }

  // 确认确实需要补种后才通知启动（老设备已完成补种绝不闪现进度条）。
  try {
    options.onStarted?.();
  } catch {
    // 进度回调异常绝不中断后台种子。
  }

  let seededBookCount = 0;
  let skippedCount = 0;
  let lastNotifiedCount = 0;
  let lastProcessedIndex = -1;
  let failed = false;

  const notifyBatch = (progress: {
    readonly seededSoFar: number;
    readonly completedIndex: number;
    readonly totalCatalogCount: number;
    readonly done: boolean;
  }): void => {
    lastNotifiedCount = Math.max(lastNotifiedCount, progress.seededSoFar);
    try {
      options.onBatchCommitted?.(progress);
    } catch {
      // UI 监听器异常绝不中断后台种子状态机。
    }
  };

  const yieldToLoop = async (): Promise<void> => {
    if (options.yieldBetweenBooks !== false) {
      await new Promise<void>((resolve) => setTimeout(resolve, options.yieldDelayMs ?? 16));
    }
  };

  try {
    const baseSeedRaw = await readAppMeta(driver, APP_META_KEYS.demoBooksSeedBaseMs);
    let baseSeedMs = parsePositiveIntMs(baseSeedRaw);
    if (baseSeedMs === null) {
      baseSeedMs = Date.now();
      await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedBaseMs, String(baseSeedMs), baseSeedMs);
    }

    const dismissedPackIds = await readDismissedDemoPackIds(driver);
    const existingMap = await readExistingPackBookMap(driver);

    for (let index = 0; index < DEMO_BOOK_CATALOG.length; index += 1) {
      if (options.signal?.aborted === true) {
        // 中途取消：不写 catalog 版本，下次冷启断点续装。
        return {
          alreadyComplete: false,
          seededBookCount,
          skippedCount,
          elapsedMs: Math.max(0, Date.now() - startedAt),
        };
      }
      const entry = DEMO_BOOK_CATALOG[index];
      if (entry === undefined) {
        throw new Error(`DEMO_BOOK_CATALOG 缺少 index ${index} 的目录项`);
      }
      if (dismissedPackIds.has(entry.packId)) {
        skippedCount += 1;
        await yieldToLoop();
        continue;
      }
      const existing = existingMap.get(entry.packId);
      if (existing !== undefined) {
        if (existing.source_type !== 'demo_pack') {
          // 绝不覆盖用户自导书。
          skippedCount += 1;
          await yieldToLoop();
          continue;
        }
        if (existing.archived === 1) {
          // 已归档行（含用户移除后未实时同步 dismissed 的场景）：跳过且不 load。
          // 真正的资格守卫由事务内 `builtinWriteMode: 'auto_seed'` 最终裁决。
          skippedCount += 1;
          await yieldToLoop();
          continue;
        }
        if (
          existing.pack_version !== null &&
          existing.pack_version >= entry.expectedPackVersion
        ) {
          // 活跃行版本已达标：跳过且不调用 load()，避免重复解析 / 哈希计算。
          skippedCount += 1;
          await yieldToLoop();
          continue;
        }
      }

      const rawPack = entry.load();
      const result = await upsertBookPack(driver, rawPack, {
        sourceType: 'demo_pack',
        builtinWriteMode: 'auto_seed',
        preserveNewerUpdatedAtMs: true,
        nowMs: baseSeedMs - index * 1000,
      });
      if (result.action !== 'unchanged') {
        seededBookCount += 1;
        lastProcessedIndex = index;
        // 全新安装 20 本恰好触发 4 次中途通知（4/8/12/16）+ 1 次最终 done:true。
        if (seededBookCount % 4 === 0 && index < DEMO_BOOK_CATALOG.length - 1) {
          notifyBatch({
            seededSoFar: seededBookCount,
            completedIndex: index,
            totalCatalogCount: DEMO_BOOK_CATALOG.length,
            done: false,
          });
        }
      }
      await yieldToLoop();
    }

    if (options.signal?.aborted === true) {
      return {
        alreadyComplete: false,
        seededBookCount,
        skippedCount,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      };
    }

    await writeAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion, DEMO_BOOK_SEED_VERSION, Date.now());
    if (seededBookCount > 0) {
      notifyBatch({
        seededSoFar: seededBookCount,
        completedIndex: DEMO_BOOK_CATALOG.length - 1,
        totalCatalogCount: DEMO_BOOK_CATALOG.length,
        done: true,
      });
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed && seededBookCount > 0 && lastNotifiedCount < seededBookCount) {
      // N03-R2：异常中止且本轮已入库但本批次尚未触发通知时补发一次批次回调，
      // 确保已入库书目不漏刷书架（不写 catalog 版本，下次冷启仍可断点续装）。
      notifyBatch({
        seededSoFar: seededBookCount,
        completedIndex: Math.max(0, lastProcessedIndex),
        totalCatalogCount: DEMO_BOOK_CATALOG.length,
        done: false,
      });
    }
  }
  return {
    alreadyComplete: false,
    seededBookCount,
    skippedCount,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  };
}

/* ------------------------------------------------------------------ */
/* Step 5：纯离线恢复内置示范书包                                       */
/* ------------------------------------------------------------------ */

/**
 * 列出本机已移除（不可见）的内置示范书。
 *
 * 判定条件严格为 `(dismissed || 已归档) && 无活跃副本`；Phase 2 尚未入库
 * （既不在 dismissed 也不在 books）的书绝不会误报为已移除。
 */
export async function listDismissedBuiltinDemoPacks(
  driver: SqliteDriver,
): Promise<readonly DismissedBuiltinDemoPack[]> {
  const dismissedPackIds = await readDismissedDemoPackIds(driver);
  const rows = await driver.getAll<{
    pack_id: string;
    source_type: string;
    pack_version: number | null;
    archived: number;
  }>('SELECT pack_id, source_type, pack_version, archived FROM books WHERE pack_id IS NOT NULL');
  /** 按 pack_id 分组（同一 packId 可能因历史升级留下多行）。 */
  const rowsByPackId = new Map<
    string,
    readonly { source_type: string; pack_version: number | null; archived: number }[]
  >();
  for (const row of rows) {
    const existing = rowsByPackId.get(row.pack_id);
    rowsByPackId.set(
      row.pack_id,
      existing === undefined
        ? [{ source_type: row.source_type, pack_version: row.pack_version, archived: row.archived }]
        : [
            ...existing,
            { source_type: row.source_type, pack_version: row.pack_version, archived: row.archived },
          ],
    );
  }
  const result: DismissedBuiltinDemoPack[] = [];
  for (const catalogEntry of DEMO_BOOK_CATALOG) {
    const packRows = rowsByPackId.get(catalogEntry.packId) ?? [];
    // 条件 1：无活跃副本（Phase 2 尚未入库的书没有行，只有未 dismissed 才会误报，
    // 由条件 4 挡住）。
    if (packRows.some((row) => row.archived === 0)) {
      continue;
    }
    // 条件 2：无任何非 demo_pack 归档冲突（用户导入书的归档历史）。
    if (packRows.some((row) => row.archived !== 0 && row.source_type !== 'demo_pack')) {
      continue;
    }
    const archivedDemoRows = packRows.filter(
      (row) => row.archived !== 0 && row.source_type === 'demo_pack',
    );
    // 条件 3：无高于目录期望版本的归档 demo_pack（绝不把高版本书降级恢复）。
    if (
      archivedDemoRows.some(
        (row) => row.pack_version !== null && row.pack_version > catalogEntry.expectedPackVersion,
      )
    ) {
      continue;
    }
    // 条件 4：已 dismissed，或存在可恢复版本的归档 demo_pack。
    const hasResumableArchivedDemo = archivedDemoRows.some(
      (row) => row.pack_version === null || row.pack_version <= catalogEntry.expectedPackVersion,
    );
    if (dismissedPackIds.has(catalogEntry.packId) || hasResumableArchivedDemo) {
      result.push({
        packId: catalogEntry.packId,
        title: catalogEntry.title,
        author: catalogEntry.author,
        expectedPackVersion: catalogEntry.expectedPackVersion,
      });
    }
  }
  return result;
}

/**
 * 纯离线恢复内置示范书包（零网络）。
 *
 * - 不传 `packIds`：恢复全部 `listDismissedBuiltinDemoPacks` 列出的书；
 * - 传入 `packIds`：按传入顺序去重，只保留目录内合法 `packId`；
 * - 每本恢复走 `upsertBookPack({ clearDemoDismissal: true })`，同一事务内
 *   清空 `dismissed_demo_pack_ids` 中对应项。
 */
export async function restoreBuiltinDemoPacks(
  driver: SqliteDriver,
  packIds?: readonly string[],
): Promise<RestoredBuiltinDemoPacksResult> {
  // 白名单 = listDismissedBuiltinDemoPacks 的严格资格判定结果；
  // 显式传入的 packIds 也必须与白名单求交集，绝不覆盖用户书 / 高版本归档书。
  const whitelist = await listDismissedBuiltinDemoPacks(driver);
  const whitelistPackIds = new Set<string>(whitelist.map((item) => item.packId));
  let targets: readonly string[];
  if (packIds === undefined) {
    targets = whitelist.map((item) => item.packId);
  } else {
    const seen = new Set<string>();
    const collected: DemoBookPackId[] = [];
    for (const packId of packIds) {
      if (!seen.has(packId) && whitelistPackIds.has(packId)) {
        seen.add(packId);
        collected.push(packId as DemoBookPackId);
      }
    }
    targets = collected;
  }

  const restoredPackIds: DemoBookPackId[] = [];
  const baseNowMs = Date.now();
  for (let idx = 0; idx < targets.length; idx += 1) {
    const packId = targets[idx];
    if (packId === undefined) {
      continue;
    }
    const rawPack = loadDemoBookPack(packId);
    if (rawPack === null) {
      continue;
    }
    const result = await upsertBookPack(driver, rawPack, {
      sourceType: 'demo_pack',
      builtinWriteMode: 'restore_builtin',
      clearDemoDismissal: true,
      nowMs: baseNowMs - idx,
    });
    // 事务内守卫可能因 TOCTOU 跳过；只有真正写库才计入，绝不虚报。
    if (result.action !== 'unchanged') {
      restoredPackIds.push(packId as DemoBookPackId);
    }
  }
  return { restoredCount: restoredPackIds.length, restoredPackIds };
}
