/**
 * T-VAN-373-R4：纯离线恢复 / 真实部分失败 / 书院刷新并发竞态回归加固。
 *
 * 覆盖三条最小行为：
 * 1. 已绑定书院时 restoreDismissedBuiltinPacks 全程零网络，并离线更新 cloudPacks 三态
 *    （含 seed 订阅回调零网络刷新）；
 * 2. 真实 SQLite 触发器让第 2 本恢复事务失败回滚（book-13 提交、book-14 回滚），
 *    UI 仍与真实 DB 一致并温和提示；
 * 3. R2-B02：refresh 的本地书架读取被并发 refreshLocalLibrary 推进
 *    `booksRequestIdRef` 后，云清单对比仍照常执行（正向加入 / 反向退出书院）。
 *
 * bootstrap.ts 不再 mock：listDismissedBuiltinDemoPacks / restoreBuiltinDemoPacks
 * 直接跑在真实内存 SQLite（openNodeSqliteTestDriver）上；仅保留对 react、
 * 网络 / sync、原生存储、toast 和 ../../db/init 的最小 mock。
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../../db/driver';
import type { CloudPackManifestEntry } from '../../sync';

type StateEntry = { value: unknown };

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

const BOOK_10_PACK_ID = 'book-10-guan-jian-dui-hua';
const BOOK_13_PACK_ID = 'book-13-zhang-kong-tan-hua';
const BOOK_14_PACK_ID = 'book-14-fei-bao-li-gou-tong';

/** 构造与真实云清单条目同形的最小 manifest entry。 */
function manifestEntryFor(packId: string, title: string): CloudPackManifestEntry {
  return {
    packId,
    packVersion: 1,
    title,
    author: '测试作者',
    kind: 'methodology',
    subtitle: null,
    summary: null,
    cover: {},
    questionCount: 10,
    chapterCount: 3,
    cardCount: 4,
    sizeBytes: 2048,
    sha256: 'ab'.repeat(32),
    updatedAtMs: 1_700_000_000_000,
  };
}

const MANIFEST_ENTRY_BOOK13 = manifestEntryFor(BOOK_13_PACK_ID, '提问的艺术');
const MANIFEST_ENTRY_BOOK14 = manifestEntryFor(BOOK_14_PACK_ID, '非暴力沟通');

const harness = vi.hoisted(() => ({
  states: [] as StateEntry[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => unknown }>,
  stateIdx: 0,
  refIdx: 0,
  effectIdx: 0,
  driver: null as unknown,
  seedListeners: [] as Array<() => void>,
  toasts: [] as Array<{ readonly message: string; readonly kind: string }>,
  onCatalogChanged: vi.fn(),
  fetchCloudPackManifestMock: vi.fn(),
  readClubServerUrlMock: vi.fn(),
  readClubSessionTokenMock: vi.fn(),
  readClubSyncStatusMock: vi.fn(),
  syncClubNowMock: vi.fn(),
  downloadAndApplyCloudPackMock: vi.fn(),
  describeCloudPackApplyToastMock: vi.fn(),
  /** AC5 回归测试：可注入的 restoreBuiltinDemoPacks 包装（null = 走真实实现）。 */
  restoreBuiltinDemoPacksImpl: null as null | ((
    driver: SqliteDriver,
    packIds?: readonly string[],
  ) => Promise<{ readonly restoredCount: number; readonly restoredPackIds: readonly string[] }>),
}));

vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const idx = harness.stateIdx++;
    if (harness.states[idx] === undefined) {
      harness.states[idx] = {
        value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
      };
    }
    const entry = harness.states[idx]!;
    const setState = (next: unknown) => {
      entry.value = typeof next === 'function'
        ? (next as (previous: unknown) => unknown)(entry.value)
        : next;
    };
    return [entry.value, setState];
  },
  useRef: (initial: unknown) => {
    const idx = harness.refIdx++;
    if (harness.refs[idx] === undefined) {
      harness.refs[idx] = { current: initial };
    }
    return harness.refs[idx]!;
  },
  useCallback: <T>(fn: T) => fn,
  useMemo: <T>(fn: () => T) => fn(),
  useEffect: (fn: () => unknown, deps?: unknown[]) => {
    const idx = harness.effectIdx++;
    harness.effects[idx] = { fn, deps };
  },
}));

vi.mock('../../ai', () => ({
  expoSecureSecretStore: {},
}));

vi.mock('../../components', () => ({
  showPillToast: (toast: { readonly message: string; readonly kind: string }) => {
    harness.toasts.push(toast);
  },
}));

vi.mock('../../club', () => ({
  describeClubApiError: () => 'club error',
}));

vi.mock('../../db/init', () => ({
  getMobileDatabase: () => harness.driver,
  initMobileLocalDatabase: async () => ({ ok: true, driver: harness.driver, snapshot: {} }),
  retryMobileLocalDatabaseInit: async () => ({ ok: true, driver: harness.driver, snapshot: {} }),
  getBackgroundDemoSeedState: () => ({ active: false, totalCount: 21 }),
  subscribeBackgroundDemoSeedState: () => () => undefined,
  subscribeDemoCatalogSeedChanged: (listener: () => void) => {
    harness.seedListeners.push(listener);
    return () => {
      harness.seedListeners = harness.seedListeners.filter((item) => item !== listener);
    };
  },
}));

/** AC5 回归测试用：默认透传真实 bootstrap；测试可注入 restoreBuiltinDemoPacks 的可暂停包装。 */
vi.mock('../../db/bootstrap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/bootstrap')>();
  return {
    ...actual,
    restoreBuiltinDemoPacks: (driver: SqliteDriver, packIds?: readonly string[]) =>
      harness.restoreBuiltinDemoPacksImpl !== null
        ? harness.restoreBuiltinDemoPacksImpl(driver, packIds)
        : actual.restoreBuiltinDemoPacks(driver, packIds),
  };
});

vi.mock('../../sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../sync')>();
  return {
    ...actual,
    fetchCloudPackManifest: (...args: unknown[]) => harness.fetchCloudPackManifestMock(...args),
    readClubServerUrl: (...args: unknown[]) => harness.readClubServerUrlMock(...args),
    readClubSessionToken: (...args: unknown[]) => harness.readClubSessionTokenMock(...args),
    readClubSyncStatus: (...args: unknown[]) => harness.readClubSyncStatusMock(...args),
    syncClubNow: (...args: unknown[]) => harness.syncClubNowMock(...args),
    downloadAndApplyCloudPack: (...args: unknown[]) => harness.downloadAndApplyCloudPackMock(...args),
    describeCloudPackApplyToast: (...args: unknown[]) => harness.describeCloudPackApplyToastMock(...args),
  };
});

import { readDismissedDemoPackIds } from '../../db/app-meta';
import { deleteBookFromLibrary } from '../../db/book-delete';
import { upsertBookPack } from '../../db/book-pack-store';
import { loadDemoBookPack, loadPrimaryDemoBookPack } from '../../db/demo-packs';
import { listLibraryBooks } from '../../db/library-store';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { useLibrary } from '../use-library';

/** 真实 restoreBuiltinDemoPacks（绕过本文件的透传 mock，供 AC1 可暂停包装放行后调用）。 */
const bootstrapActual = await vi.importActual<
  typeof import('../../db/bootstrap')
>('../../db/bootstrap');

/** 真实内存库直接入库一本内置示范书（不带 builtinWriteMode 守卫）。 */
async function seedDemoBook(driver: SqliteDriver, packId: string): Promise<void> {
  const rawPack = packId === BOOK_10_PACK_ID ? loadPrimaryDemoBookPack() : loadDemoBookPack(packId);
  if (rawPack === null) {
    throw new Error(`缺少示范书包：${packId}`);
  }
  await upsertBookPack(driver, rawPack, { sourceType: 'demo_pack', nowMs: Date.now() });
}

/** 真实内存库：入库 book-10 与 book-13，再移除 book-13（留下 1 本活跃书）。 */
async function seedTwoActiveBooksThenRemoveBook13(driver: SqliteDriver): Promise<void> {
  await seedDemoBook(driver, BOOK_10_PACK_ID);
  await seedDemoBook(driver, BOOK_13_PACK_ID);
  const removed = await deleteBookFromLibrary(driver, {
    bookId: BOOK_13_PACK_ID,
    localDate: '2026-12-28',
    nowMs: Date.now(),
  });
  expect(removed).toEqual({ deleted: true, canRestoreBuiltinOffline: true });
  expect(await listLibraryBooks(driver)).toHaveLength(1);
}

/** 可确定性暂停的书架读取驱动：拦截一次 listLibraryBooks 主查询并挂起，测试手动放行。 */
interface PausableGate {
  arm(): void;
  release(): void;
  readonly entered: boolean;
}

function createPausableShelfDriver(inner: SqliteDriver): SqliteDriver & PausableGate {
  let armed = false;
  let gateEntered = false;
  let releaseGate: (() => void) | null = null;
  /** listLibraryBooks 主查询特征：books 表活跃行 + 最近更新倒序。 */
  const matchesShelfRead = (sql: string): boolean =>
    sql.includes('FROM books')
    && sql.includes('WHERE archived = 0')
    && sql.includes('ORDER BY updated_at_ms DESC');
  return {
    exec: (sql) => inner.exec(sql),
    run: (sql, params) => inner.run(sql, params),
    getFirst: (sql, params) => inner.getFirst(sql, params),
    getAll: async (sql, params) => {
      if (armed && matchesShelfRead(sql)) {
        armed = false;
        gateEntered = true;
        await new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
      }
      return inner.getAll(sql, params);
    },
    withTransaction: (work) => inner.withTransaction(work),
    withSavepoint: (work) => inner.withSavepoint(work),
    close: () => inner.close(),
    arm: () => {
      armed = true;
      gateEntered = false;
    },
    release: () => {
      releaseGate?.();
      releaseGate = null;
    },
    get entered() {
      return gateEntered;
    },
  };
}

function renderHook() {
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effectIdx = 0;
  return useLibrary({ onCatalogChanged: harness.onCatalogChanged });
}

async function waitForCondition(predicate: () => boolean, attempts = 80): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('等待条件超时');
}

/** 排空事件循环（不控制任何竞态，只等已启动的纯本地 / 云清单刷新收敛）。 */
/** 触发 hook 渲染期注册的 loadBooks effect（纯本地，不触网）。 */
function runLoadBooksEffect(): void {
  const effect = harness.effects[2];
  expect(effect).toBeDefined();
  effect?.fn();
}

/** 注册 seed 订阅回调（渲染期 effect，只订阅不触网）。 */
function registerSeedSubscription(): void {
  const effect = harness.effects[4];
  expect(effect).toBeDefined();
  effect?.fn();
  expect(harness.seedListeners).toHaveLength(1);
}

/** 清空网络 / 回调侧写，隔离恢复流程的零网络断言。 */
function clearNetworkAndCallbackMocks(): void {
  harness.fetchCloudPackManifestMock.mockClear();
  harness.readClubServerUrlMock.mockClear();
  harness.readClubSessionTokenMock.mockClear();
  harness.syncClubNowMock.mockClear();
  harness.onCatalogChanged.mockClear();
  harness.toasts = [];
}

beforeEach(() => {
  harness.states = [];
  harness.refs = [];
  harness.effects = [];
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effectIdx = 0;
  harness.driver = null;
  harness.seedListeners = [];
  harness.toasts = [];
  harness.restoreBuiltinDemoPacksImpl = null;
  harness.onCatalogChanged.mockReset();
  harness.fetchCloudPackManifestMock.mockReset().mockResolvedValue({
    ok: true,
    manifest: {
      ok: true,
      updatedAtMs: null,
      packs: [MANIFEST_ENTRY_BOOK13, MANIFEST_ENTRY_BOOK14],
    },
  });
  harness.readClubServerUrlMock.mockReset().mockResolvedValue('https://club.example.com');
  harness.readClubSessionTokenMock.mockReset().mockResolvedValue('token');
  harness.readClubSyncStatusMock.mockReset().mockResolvedValue({
    configured: true,
    hasToken: true,
    member: null,
  });
  harness.syncClubNowMock.mockReset().mockResolvedValue({ status: 'synced' });
  harness.downloadAndApplyCloudPackMock.mockReset().mockResolvedValue({
    ok: false,
    kind: 'network',
    status: null,
    errorCode: null,
    message: 'unused',
    lockedUntilMs: null,
  });
  harness.describeCloudPackApplyToastMock.mockReset().mockReturnValue('unused');
});

describe('T-VAN-373-R4 纯离线恢复、真实部分失败与书院刷新并发竞态', () => {
  it('已绑定书院时恢复内置书全程零网络，并离线更新云清单三态（含 seed 订阅回调零网络刷新）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await seedTwoActiveBooksThenRemoveBook13(driver);
      harness.driver = driver;

      const c1 = renderHook();
      // 首屏本地加载：真实 listDismissedBuiltinDemoPacks 同步 1 本活跃书与 1 本缺失内置书，不触网。
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().dismissedBuiltinPackCount === 1);
      const loaded = renderHook();
      expect(loaded.books).toHaveLength(1);
      expect(harness.fetchCloudPackManifestMock).toHaveBeenCalledTimes(0);

      // 已绑定书院：静默拉取一次云清单，此时 book-13 应为可下载态。
      await c1.refreshCloudPacks();
      expect(harness.fetchCloudPackManifestMock).toHaveBeenCalledTimes(1);
      const beforeRestore = renderHook();
      const beforeItem = beforeRestore.cloudPacks.find(
        (item) => item.entry.packId === BOOK_13_PACK_ID,
      );
      expect(beforeItem?.status).toBe('not_installed');
      expect(beforeItem?.actionLabel).toBe('下载');

      clearNetworkAndCallbackMocks();

      await c1.restoreDismissedBuiltinPacks();

      // 全程零网络：不拉 manifest、不读书院配置、不触发同步。
      expect(harness.fetchCloudPackManifestMock).toHaveBeenCalledTimes(0);
      expect(harness.readClubServerUrlMock).toHaveBeenCalledTimes(0);
      expect(harness.readClubSessionTokenMock).toHaveBeenCalledTimes(0);
      expect(harness.syncClubNowMock).toHaveBeenCalledTimes(0);
      expect(harness.toasts).toEqual([{ message: '已找回 1 本内置书，已放回书房', kind: 'checkin' }]);

      const c2 = renderHook();
      expect(c2.books).toHaveLength(2);
      expect(c2.books.map((book) => book.id)).toContain(BOOK_13_PACK_ID);
      expect(c2.dismissedBuiltinPackCount).toBe(0);
      const restoredItem = c2.cloudPacks.find((item) => item.entry.packId === BOOK_13_PACK_ID);
      expect(restoredItem?.status).toBe('installed');
      expect(restoredItem?.localBookId).toBe(BOOK_13_PACK_ID);
      expect(restoredItem?.actionLabel).toContain('已装');
      expect(harness.onCatalogChanged.mock.calls.length).toBeGreaterThanOrEqual(1);

      // 订阅回调走 refreshLocalLibrary：再次移除后触发 seed 回调，仍零网络且书架与 DB 同步。
      const removedAgain = await deleteBookFromLibrary(driver, {
        bookId: BOOK_13_PACK_ID,
        localDate: '2026-12-28',
        nowMs: Date.now(),
      });
      expect(removedAgain).toEqual({ deleted: true, canRestoreBuiltinOffline: true });
      clearNetworkAndCallbackMocks();

      renderHook();
      registerSeedSubscription();
      harness.seedListeners[0]!();
      await waitForCondition(() => renderHook().books.length === 1);

      const c3 = renderHook();
      expect(c3.books).toHaveLength(1);
      expect(c3.dismissedBuiltinPackCount).toBe(1);
      expect(harness.fetchCloudPackManifestMock).toHaveBeenCalledTimes(0);
      expect(harness.readClubServerUrlMock).toHaveBeenCalledTimes(0);
      expect(harness.readClubSessionTokenMock).toHaveBeenCalledTimes(0);
      expect(harness.onCatalogChanged.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      await driver.close();
    }
  });

  it('真实触发器让第 2 本恢复事务失败回滚：book-13 提交、book-14 回滚并温和提示', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await seedDemoBook(driver, BOOK_10_PACK_ID);
      await seedDemoBook(driver, BOOK_13_PACK_ID);
      await seedDemoBook(driver, BOOK_14_PACK_ID);
      const removed13 = await deleteBookFromLibrary(driver, {
        bookId: BOOK_13_PACK_ID,
        localDate: '2026-12-28',
        nowMs: Date.now(),
      });
      expect(removed13).toEqual({ deleted: true, canRestoreBuiltinOffline: true });
      const removed14 = await deleteBookFromLibrary(driver, {
        bookId: BOOK_14_PACK_ID,
        localDate: '2026-12-28',
        nowMs: Date.now(),
      });
      expect(removed14).toEqual({ deleted: true, canRestoreBuiltinOffline: true });
      expect(await listLibraryBooks(driver)).toHaveLength(1);

      // 真实 SQLite 触发器：精准让 book-14 恢复事务里的 `UPDATE books ... archived = 0`
      // ABORT 回滚；book-13 在目录顺序上先恢复、先提交，不受影响。
      await driver.exec(
        `CREATE TRIGGER fail_book14_restore
           BEFORE UPDATE ON books
           WHEN NEW.id = '${BOOK_14_PACK_ID}' AND NEW.archived = 0
         BEGIN
           SELECT RAISE(ABORT, 'simulated book-14 restore failure');
         END;`,
      );

      harness.driver = driver;
      const c1 = renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().dismissedBuiltinPackCount === 2);
      await c1.refreshCloudPacks();
      const beforeItems = renderHook().cloudPacks;
      expect(beforeItems.map((item) => item.entry.packId)).toEqual([
        BOOK_13_PACK_ID,
        BOOK_14_PACK_ID,
      ]);
      expect(beforeItems.map((item) => item.status)).toEqual(['not_installed', 'not_installed']);

      clearNetworkAndCallbackMocks();

      await expect(c1.restoreDismissedBuiltinPacks()).resolves.toBeUndefined();

      // 1. 全程零网络。
      expect(harness.fetchCloudPackManifestMock).toHaveBeenCalledTimes(0);
      expect(harness.readClubServerUrlMock).toHaveBeenCalledTimes(0);
      expect(harness.readClubSessionTokenMock).toHaveBeenCalledTimes(0);
      expect(harness.syncClubNowMock).toHaveBeenCalledTimes(0);
      // 2. 温和失败提示。
      expect(harness.toasts).toEqual([
        { message: '恢复内置书没有完成，稍后再试一次', kind: 'poke' },
      ]);

      // 3. 本地书架 2 本活跃书：book-10 与 book-13，绝无 book-14。
      const c2 = renderHook();
      expect(c2.books).toHaveLength(2);
      expect(c2.books.map((book) => book.id)).toEqual(
        expect.arrayContaining([BOOK_10_PACK_ID, BOOK_13_PACK_ID]),
      );
      // 4. 缺失内置书只剩 book-14 一本。
      expect(c2.dismissedBuiltinPackCount).toBe(1);
      // 6. 云清单三态：book-13 已装、book-14 仍可下载。
      const item13 = c2.cloudPacks.find((item) => item.entry.packId === BOOK_13_PACK_ID);
      const item14 = c2.cloudPacks.find((item) => item.entry.packId === BOOK_14_PACK_ID);
      expect(item13?.status).toBe('installed');
      expect(item13?.localBookId).toBe(BOOK_13_PACK_ID);
      expect(item14?.status).toBe('not_installed');
      // 7. 宿主目录回调被调用。
      expect(harness.onCatalogChanged.mock.calls.length).toBeGreaterThanOrEqual(1);

      // 5. 真实 SQLite 终态：book-13 已恢复并离开 dismissed 清单，book-14 原样保留。
      const rows = await driver.getAll<{ id: string; archived: number }>(
        'SELECT id, archived FROM books WHERE pack_id IN (?, ?) ORDER BY pack_id ASC',
        [BOOK_13_PACK_ID, BOOK_14_PACK_ID],
      );
      const row13 = rows.find((row) => row.id === BOOK_13_PACK_ID);
      const row14 = rows.find((row) => row.id === BOOK_14_PACK_ID);
      expect(row13?.archived).toBe(0);
      expect(row14?.archived).toBe(1);
      const dismissedIds = await readDismissedDemoPackIds(driver);
      expect(dismissedIds.has(BOOK_13_PACK_ID)).toBe(false);
      expect(dismissedIds.has(BOOK_14_PACK_ID)).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('R2-B02 正向竞态：refresh 暂停期间 seed 回调推进请求版本，云清单仍被拉取且会话态成立', async () => {
    const rawDriver = await openNodeSqliteTestDriver();
    const driver = createPausableShelfDriver(rawDriver);
    try {
      await runLocalMigrations(driver);
      await seedTwoActiveBooksThenRemoveBook13(driver);
      // 初始未绑定书院。
      harness.readClubServerUrlMock.mockReset().mockResolvedValue(null);
      harness.readClubSessionTokenMock.mockReset().mockResolvedValue(null);
      harness.driver = driver;

      const c0 = renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().dismissedBuiltinPackCount === 1);
      expect(renderHook().hasClubSession).toBe(false);

      // 切换为已绑定书院，触发 refresh：其 listLibraryBooks 主查询被确定性挂起。
      harness.readClubServerUrlMock.mockResolvedValue('https://club.example.com');
      harness.readClubSessionTokenMock.mockResolvedValue('token');
      driver.arm();
      const refreshPromise = c0.refresh();
      await waitForCondition(() => driver.entered);
      expect(harness.fetchCloudPackManifestMock).toHaveBeenCalledTimes(0);

      // 竞态：refresh 挂起期间 seed 回调（refreshLocalLibrary）推进 booksRequestIdRef 并完成。
      // 先向真实 SQLite 写入另一本未安装的内置书（book-14），让书架内容真正变化，
      // 避免 books.length 条目被挂起前的旧快照提前满足（R3-N01 消除假绿窗口）。
      await seedDemoBook(rawDriver, BOOK_14_PACK_ID);
      renderHook();
      registerSeedSubscription();
      harness.seedListeners[0]!();
      await waitForCondition(() =>
        renderHook().books.some((book) => book.id === BOOK_14_PACK_ID),
      );
      expect(harness.fetchCloudPackManifestMock).toHaveBeenCalledTimes(0);

      // 放行 refresh，等待目标状态收敛（不用固定 drainEventLoop 掩盖竞态）。
      driver.release();
      await refreshPromise;
      await waitForCondition(
        () =>
          renderHook().cloudPacksStatus === 'ready'
          && harness.fetchCloudPackManifestMock.mock.calls.length === 1,
      );

      // 云清单对比没有被竞态吞掉：manifest 被拉取，会话态与清单同时成立。
      expect(harness.fetchCloudPackManifestMock).toHaveBeenCalledTimes(1);
      const after = renderHook();
      expect(after.hasClubSession).toBe(true);
      expect(after.cloudPacks.length).toBeGreaterThan(0);
      const item = after.cloudPacks.find((entry) => entry.entry.packId === BOOK_13_PACK_ID);
      expect(item?.status).toBe('not_installed');
    } finally {
      driver.release();
      await rawDriver.close();
    }
  });

  it('R2-B02 反向竞态：refresh 暂停期间退出书院，放行后会话态清空且 cloudPacks 清空', async () => {
    const rawDriver = await openNodeSqliteTestDriver();
    const driver = createPausableShelfDriver(rawDriver);
    try {
      await runLocalMigrations(driver);
      await seedTwoActiveBooksThenRemoveBook13(driver);
      harness.driver = driver;

      const c0 = renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().dismissedBuiltinPackCount === 1);
      // 先建立已绑定 + cloudPacks 非空的基线。
      await c0.refreshCloudPacks();
      const baseline = renderHook();
      expect(baseline.hasClubSession).toBe(true);
      expect(baseline.cloudPacks.length).toBeGreaterThan(0);

      // 切换为未绑定书院并触发 refresh，同样确定性挂起在 listLibraryBooks。
      harness.readClubServerUrlMock.mockResolvedValue(null);
      harness.readClubSessionTokenMock.mockResolvedValue(null);
      driver.arm();
      const refreshPromise = c0.refresh();
      await waitForCondition(() => driver.entered);

      // 竞态：refresh 挂起期间 seed 回调推进 booksRequestIdRef 并完成。
      // 同样先写入 book-14 让书架真正变化，等待新书出现在 books 中再放行。
      await seedDemoBook(rawDriver, BOOK_14_PACK_ID);
      renderHook();
      registerSeedSubscription();
      harness.seedListeners[0]!();
      await waitForCondition(() =>
        renderHook().books.some((book) => book.id === BOOK_14_PACK_ID),
      );
      expect(renderHook().hasClubSession).toBe(true);
      expect(renderHook().cloudPacks.length).toBeGreaterThan(0);

      // 放行 refresh，等待目标状态收敛。
      driver.release();
      await refreshPromise;
      await waitForCondition(() => renderHook().cloudPacksStatus === 'unbound');

      // 退出书院：即使 booksRequestId 被推进，refreshCloudPacks 仍要把会话态与清单清空。
      const after = renderHook();
      expect(after.hasClubSession).toBe(false);
      expect(after.cloudPacks).toEqual([]);
      expect(after.cloudPacksStatus).toBe('unbound');
    } finally {
      driver.release();
      await rawDriver.close();
    }
  });

  it('AC1：恢复进行中 deleteBook 立即抛错且不改库；downloadCloudPack 温和提示且不下载', async () => {
    const rawDriver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(rawDriver);
      await seedTwoActiveBooksThenRemoveBook13(rawDriver);
      harness.driver = rawDriver;

      const c0 = renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().dismissedBuiltinPackCount === 1);
      await c0.refreshCloudPacks();
      clearNetworkAndCallbackMocks();

      // 让恢复流程在真实 restore 调用上挂起（restore 单飞位已置位）。
      let releaseRestore!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseRestore = resolve;
      });
      harness.restoreBuiltinDemoPacksImpl = async (driver, packIds) => {
        await gate;
        return bootstrapActual.restoreBuiltinDemoPacks(driver, packIds);
      };
      const restorePromise = c0.restoreDismissedBuiltinPacks();
      // 等到 restore 进入挂起（restoringBuiltinPacksRef 已为 true）。
      await waitForCondition(() => renderHook().restoringBuiltinPacks === true);

      // deleteBook：立即抛错，且数据库零改动（book-13 仍是移除态）。
      await expect(c0.deleteBook(BOOK_10_PACK_ID)).rejects.toThrow('正在恢复内置书，请稍后再移除');
      const booksAfterDeleteAttempt = await listLibraryBooks(rawDriver);
      expect(booksAfterDeleteAttempt).toHaveLength(1);
      expect(booksAfterDeleteAttempt[0]?.id).toBe(BOOK_10_PACK_ID);

      // downloadCloudPack：温和提示并直接返回，不发起下载。
      await c0.downloadCloudPack(BOOK_13_PACK_ID);
      expect(harness.downloadAndApplyCloudPackMock).toHaveBeenCalledTimes(0);
      expect(harness.toasts).toEqual([
        { message: '正在恢复内置书，请稍后再下载', kind: 'poke' },
      ]);

      // 放行恢复完成，清理挂起状态。
      releaseRestore();
      await restorePromise;
      expect(await listLibraryBooks(rawDriver)).toHaveLength(2);
    } finally {
      await rawDriver.close();
    }
  });

  it('AC2：恢复提交后 refresh 抢占 refreshLocalLibrary 且云端断网时，books 与缓存三态仍同步为 installed', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await seedTwoActiveBooksThenRemoveBook13(driver);
      harness.driver = driver;

      const c0 = renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().dismissedBuiltinPackCount === 1);
      // 先建立已绑定书院 + book-13 为 not_installed 的基线。
      await c0.refreshCloudPacks();
      const baseline = renderHook();
      const baselineItem = baseline.cloudPacks.find(
        (item) => item.entry.packId === BOOK_13_PACK_ID,
      );
      expect(baselineItem?.status).toBe('not_installed');
      expect(baseline.cloudPacksStatus).toBe('ready');

      // 恢复提交，但让恢复流程内的 refreshLocalLibrary 被手动 refresh() 抢占
      // （booksRequestIdRef 被推进），且云端 manifest 断网失败。
      harness.fetchCloudPackManifestMock.mockReset().mockResolvedValue({
        ok: false,
        kind: 'network',
        status: null,
        errorCode: null,
        message: 'offline',
        lockedUntilMs: null,
      });
      // 订阅 seed 回调以在恢复后手动触发 refresh() 抢占。
      registerSeedSubscription();

      await c0.restoreDismissedBuiltinPacks();

      // 恢复完成后手动触发一次 refresh()（模拟目录变更触发的抢占刷新），
      // 其书架写回会推进 booksRequestIdRef，覆盖恢复流程 refreshLocalLibrary 的写回窗口。
      harness.seedListeners[0]?.();
      await waitForCondition(
        () => renderHook().books.some((book) => book.id === BOOK_13_PACK_ID),
      );
      await c0.refresh();

      // 断网下 manifest 拉取失败：整体状态停留在 error，但缓存三态必须
      // 已随最新本地书架同步重算为 installed，而不是停留在 not_installed。
      await waitForCondition(() => renderHook().cloudPacksStatus === 'error');
      const after = renderHook();
      expect(after.books.some((book) => book.id === BOOK_13_PACK_ID)).toBe(true);
      const restoredItem = after.cloudPacks.find(
        (item) => item.entry.packId === BOOK_13_PACK_ID,
      );
      expect(restoredItem?.status).toBe('installed');
      expect(restoredItem?.localBookId).toBe(BOOK_13_PACK_ID);
    } finally {
      await driver.close();
    }
  });

  it('按本勾选护栏：空数组不写库不弹错，显式无变化 packIds 温和提示，指定单本只恢复一本', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await seedTwoActiveBooksThenRemoveBook13(driver);
      harness.driver = driver;

      const hook = renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().dismissedBuiltinPackCount === 1);
      const loaded = renderHook();
      expect(loaded.dismissedBuiltinPacks.map((item) => item.packId)).toEqual([BOOK_13_PACK_ID]);
      expect(loaded.dismissedBuiltinPacks[0]?.title).toBe('掌控谈话');
      expect(loaded.dismissedBuiltinPacks[0]?.author).toContain('克里斯·沃斯');

      clearNetworkAndCallbackMocks();
      await hook.restoreDismissedBuiltinPacks([]);
      expect(harness.toasts).toEqual([]);
      expect(renderHook().books).toHaveLength(1);
      expect(renderHook().dismissedBuiltinPackCount).toBe(1);

      await hook.restoreDismissedBuiltinPacks([BOOK_14_PACK_ID]);
      expect(harness.toasts).toEqual([
        { message: '所选内置书暂无可找回的内容', kind: 'poke' },
      ]);
      expect(renderHook().books).toHaveLength(1);
      expect(renderHook().dismissedBuiltinPackCount).toBe(1);

      clearNetworkAndCallbackMocks();
      await hook.restoreDismissedBuiltinPacks([BOOK_13_PACK_ID]);
      expect(harness.toasts).toEqual([
        { message: '已找回 1 本内置书，已放回书房', kind: 'checkin' },
      ]);
      expect(renderHook().books).toHaveLength(2);
      expect(renderHook().dismissedBuiltinPackCount).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

describe('T-VAN-387-B1 P0-1 恢复入口、三路移除提示与抽屉接线', () => {
  const useLibrarySource = readSource('../use-library.ts');
  const appSource = readSource('../../../app/index.tsx');
  const sheetSource = readSource('../../components/motion/MultiDetentSpringSheet.tsx');

  it('恢复成功 Toast 改为「已找回 N 本内置书，已放回书房」', () => {
    expect(useLibrarySource).toContain(
      '已找回 ${result.restoredCount} 本内置书，已放回书房',
    );
    expect(useLibrarySource).not.toContain('已恢复 ${result.restoredCount} 本内置书');
  });

  it('handleDeleteBook 删除成功 Toast 按实际删除资格三路分流（永久删除 / 收起内置书 / 本机移除）', () => {
    const viewModelSource = readSource('../view-model.ts');
    expect(viewModelSource).toContain('已永久删除这本书');
    expect(viewModelSource).toContain('已先收起这本书，随时可在书房底部找回');
    expect(viewModelSource).toContain('已从本机移除这本书');
    expect(appSource).toContain('buildBookRemovalToastMessage({');
    expect(appSource).toContain('result.canRestoreBuiltinOffline ?? preview.canRestoreBuiltinOffline');
  });

  it('LibraryTab 接收加载 / 错误态与恢复 props，并在全部藏书下方按缺失数渲染找回卡片', () => {
    expect(appSource).toContain('readonly status: LibraryStatus;');
    expect(appSource).toContain('readonly errorMessage: string | null;');
    expect(appSource).toContain('readonly onRefresh: () => void;');
    expect(appSource).toContain('readonly dismissedBuiltinPackCount: number;');
    expect(appSource).toContain('readonly restoringBuiltinPacks: boolean;');
    expect(appSource).toContain(
      'readonly onRestoreDismissedBuiltinPacks: (packIds?: readonly string[]) => void;',
    );
    expect(appSource).toContain('status={library.status}');
    expect(appSource).toContain('errorMessage={library.errorMessage}');
    expect(appSource).toContain('onRefresh={handleRefreshLibrary}');
    expect(appSource).toContain('dismissedBuiltinPackCount={library.dismissedBuiltinPackCount}');
    expect(appSource).toContain('restoringBuiltinPacks={library.restoringBuiltinPacks}');
    expect(appSource).toContain(
      'onRestoreDismissedBuiltinPacks={handleRestoreDismissedBuiltinPacks}',
    );
    expect(appSource).toContain('dismissedBuiltinPackCount > 0');
    expect(appSource).toContain('<DismissedBuiltinBooksCard');
    expect(appSource).toContain('count={dismissedBuiltinPackCount}');
    expect(appSource).toContain('restoring={restoringBuiltinPacks}');
    expect(appSource).toContain('onRestore={onRestoreDismissedBuiltinPacks}');
  });

  it('抽屉把找回卡片挪到导入列表顶部，旧入口不再出现，且自动收起带完整条件', () => {
    const cardIndex = sheetSource.indexOf('<DismissedBuiltinBooksCard');
    const importMapIndex = sheetSource.indexOf('IMPORT_ITEMS.map');
    expect(cardIndex).toBeGreaterThan(-1);
    expect(importMapIndex).toBeGreaterThan(-1);
    expect(cardIndex).toBeLessThan(importMapIndex);
    expect(sheetSource).not.toContain('恢复已移除的内置书包');
    expect(sheetSource).toContain(
      'readonly onRestoreDismissedBuiltinPacks?: (packIds?: readonly string[]) => void;',
    );
    expect(sheetSource).toContain('triggeredFromSheet');
    expect(sheetSource).toContain('restoreSheetSessionRef');
    expect(sheetSource).toContain('restoreSessionId');
    expect(sheetSource).toContain('key={sheetSessionId}');
    expect(sheetSource).toContain('shouldAutoCloseSheetAfterRestore({');
    expect(sheetSource).toContain('close();');
    expect(sheetSource).toContain('meta="完整书包升级、绑定本地书等进阶功能"');
  });
});

