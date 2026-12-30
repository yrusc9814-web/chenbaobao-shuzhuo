/**
 * T-VAN-387-B1 P0-2：书房加载 / 错误态 / 重试闭环回归。
 *
 * 覆盖五条最小行为：
 * a. 首次本地加载失败 → error 态 + 温和文案 + 空书架；
 * b. 错误态重试先回 loading 并清掉旧错误；再次失败仍回到 error，不永久卡加载；
 * c. 恢复可读后重试 → ready + 清空错误 + 书架出现内置书；
 * d. 已有书时刷新失败保留上一帧：不闪白、不回 loading、不清空 books；
 * e. 静态源码断言：LibraryTab 状态分流 / 重试键 / 找回卡片，
 *    以及 refresh 尾部 refreshCloudPacks 位于 requestId 守卫之外。
 *
 * bootstrap.ts 不 mock：真实内存 SQLite（openNodeSqliteTestDriver）直接入库
 * 主推内置书包；仅保留对 react、网络 / sync、原生存储、toast 和 ../../db/init 的最小 mock。
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../../db/driver';

type StateEntry = { value: unknown };

const PRIMARY_BOOK_ID = 'book-10-guan-jian-dui-hua';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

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

import { upsertBookPack } from '../../db/book-pack-store';
import { loadPrimaryDemoBookPack } from '../../db/demo-packs';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { useLibrary } from '../use-library';

/** 可开关失败、可确定性暂停的书架读取驱动。 */
interface ControllableShelfDriver extends SqliteDriver {
  setFail(fail: boolean): void;
  armPause(): void;
  release(): void;
  readonly entered: boolean;
}

function createControllableShelfDriver(inner: SqliteDriver): ControllableShelfDriver {
  let fail = false;
  let pauseArmed = false;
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
      if (matchesShelfRead(sql)) {
        if (pauseArmed) {
          pauseArmed = false;
          gateEntered = true;
          await new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
        }
        if (fail) {
          throw new Error('simulated shelf read failure');
        }
      }
      return inner.getAll(sql, params);
    },
    withTransaction: (work) => inner.withTransaction(work),
    withSavepoint: (work) => inner.withSavepoint(work),
    close: () => inner.close(),
    setFail: (next: boolean) => {
      fail = next;
    },
    armPause: () => {
      pauseArmed = true;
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

/** 触发 hook 渲染期注册的 loadBooks effect（纯本地，不触网）。 */
function runLoadBooksEffect(): void {
  const effect = harness.effects[2];
  expect(effect).toBeDefined();
  effect?.fn();
}

/** 触发 hook 渲染期注册的后台补种订阅 effect。 */
function registerSeedSubscription(): void {
  const effect = harness.effects[4];
  expect(effect).toBeDefined();
  effect?.fn();
}

/** 新建内存库、跑迁移并入库主推内置书，再套上可控书架驱动。 */
async function createSeededShelfDriver(): Promise<{
  readonly raw: SqliteDriver;
  readonly driver: ControllableShelfDriver;
}> {
  const raw = await openNodeSqliteTestDriver();
  await runLocalMigrations(raw);
  const pack = loadPrimaryDemoBookPack();
  if (pack === null) {
    throw new Error('缺少主推示范书包');
  }
  await upsertBookPack(raw, pack, { sourceType: 'demo_pack', nowMs: Date.now() });
  const driver = createControllableShelfDriver(raw);
  harness.driver = driver;
  return { raw, driver };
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
  harness.onCatalogChanged.mockReset();
  // 云端静默：未绑定书院，refresh 尾部的 refreshCloudPacks 早退且不触网。
  harness.fetchCloudPackManifestMock.mockReset().mockResolvedValue({
    ok: true,
    manifest: { ok: true, updatedAtMs: null, packs: [] },
  });
  harness.readClubServerUrlMock.mockReset().mockResolvedValue(null);
  harness.readClubSessionTokenMock.mockReset().mockResolvedValue(null);
  harness.readClubSyncStatusMock.mockReset().mockResolvedValue({
    configured: false,
    hasToken: false,
    member: null,
  });
  harness.syncClubNowMock.mockReset().mockResolvedValue({ status: 'unbound' });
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

describe('T-VAN-387-B1 P0-2 书房加载 / 错误态 / 重试闭环', () => {
  it('a. 首次加载失败：error 态 + 温和文案 + 空书架', async () => {
    const { raw, driver } = await createSeededShelfDriver();
    try {
      driver.setFail(true);
      renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().status === 'error');

      const after = renderHook();
      expect(after.status).toBe('error');
      expect(after.errorMessage).toBe('本地书房读取失败，请稍后再试。');
      expect(after.books).toHaveLength(0);
    } finally {
      await raw.close();
    }
  });

  it('b. 错误态重试：先回 loading 并清掉旧错误；再次失败仍回到 error，不永久卡加载', async () => {
    const { raw, driver } = await createSeededShelfDriver();
    try {
      driver.setFail(true);
      renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().status === 'error');

      driver.armPause();
      const retryPromise = renderHook().refresh();
      await waitForCondition(() => driver.entered);
      const loading = renderHook();
      expect(loading.status).toBe('loading');
      expect(loading.errorMessage).toBeNull();

      driver.release();
      await retryPromise;
      const failedAgain = renderHook();
      expect(failedAgain.status).toBe('error');
      expect(failedAgain.errorMessage).toBe('本地书房读取失败，请稍后再试。');
      expect(failedAgain.books).toHaveLength(0);
    } finally {
      driver.release();
      await raw.close();
    }
  });

  it('c. 关闭失败后再次 refresh：ready + 清空错误 + 书架出现内置书', async () => {
    const { raw, driver } = await createSeededShelfDriver();
    try {
      driver.setFail(true);
      renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().status === 'error');

      driver.setFail(false);
      await renderHook().refresh();
      const after = renderHook();
      expect(after.status).toBe('ready');
      expect(after.errorMessage).toBeNull();
      expect(after.books.map((book) => book.id)).toContain(PRIMARY_BOOK_ID);
    } finally {
      await raw.close();
    }
  });

  it('M02-R2：书架错误态下 refreshCloudPacks 成功重读本地 books 后恢复 ready 并清空错误', async () => {
    const { raw, driver } = await createSeededShelfDriver();
    try {
      driver.setFail(true);
      renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().status === 'error');
      expect(renderHook().books).toHaveLength(0);

      // 已绑定书院（有服务地址 + 会话 Token），本地书架读取恢复。
      harness.readClubServerUrlMock.mockResolvedValue('https://club.example');
      harness.readClubSessionTokenMock.mockResolvedValue('session-token');
      driver.setFail(false);
      await renderHook().refreshCloudPacks();

      const after = renderHook();
      expect(after.status).toBe('ready');
      expect(after.errorMessage).toBeNull();
      expect(after.books.map((book) => book.id)).toContain(PRIMARY_BOOK_ID);
    } finally {
      await raw.close();
    }
  });

  it('d. 已有书时刷新失败保留上一帧：不回 loading、不清空 books、不设错误', async () => {
    const { raw, driver } = await createSeededShelfDriver();
    try {
      renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().status === 'ready');
      const baseline = renderHook();
      expect(baseline.books.length).toBeGreaterThan(0);

      driver.setFail(true);
      driver.armPause();
      const refreshPromise = renderHook().refresh();
      await waitForCondition(() => driver.entered);
      const paused = renderHook();
      expect(paused.status).toBe('ready');
      expect(paused.books.length).toBeGreaterThan(0);

      driver.release();
      await refreshPromise;
      const after = renderHook();
      expect(after.status).toBe('ready');
      expect(after.errorMessage).toBeNull();
      expect(after.books.map((book) => book.id)).toContain(PRIMARY_BOOK_ID);
    } finally {
      driver.release();
      await raw.close();
    }
  });

  it('f. M02 并发交错：错误态重试与后台补种同时失败时回到 error，不永久卡 loading', async () => {
    const { raw, driver } = await createSeededShelfDriver();
    try {
      driver.setFail(true);
      renderHook();
      runLoadBooksEffect();
      await waitForCondition(() => renderHook().status === 'error');

      driver.armPause();
      const retryPromise = renderHook().refresh();
      await waitForCondition(() => driver.entered);
      expect(renderHook().status).toBe('loading');
      expect(renderHook().errorMessage).toBeNull();

      // 重试读取挂起期间，后台补种通知触发 refreshLocalLibrary（成为最新请求）且读取失败。
      renderHook();
      registerSeedSubscription();
      harness.seedListeners[0]?.();
      await waitForCondition(() => renderHook().status === 'error');

      const afterInterleave = renderHook();
      expect(afterInterleave.status).toBe('error');
      expect(afterInterleave.errorMessage).toBe('本地书房读取失败，请稍后再试。');
      expect(afterInterleave.books).toHaveLength(0);

      // 放行迟到的旧重试读取：旧请求失败不得覆盖最新结果，也不能把错误态打回 loading。
      driver.release();
      await retryPromise;
      const settled = renderHook();
      expect(settled.status).toBe('error');
      expect(settled.books).toHaveLength(0);
    } finally {
      driver.release();
      await raw.close();
    }
  });

  it('e. 静态源码断言：状态分流 / 重试键 / 找回卡片，以及尾部 refreshCloudPacks 不在 requestId 守卫内', () => {
    const appSource = readSource('../../../app/index.tsx');
    const useLibrarySource = readSource('../use-library.ts');

    expect(appSource).toContain("status === 'loading' && books.length === 0");
    expect(appSource).toContain('正在整理书架，内置书马上就绪…');
    expect(appSource).toContain("status === 'error' && books.length === 0");
    expect(appSource).toContain('本地书房暂时打不开，请稍后再试。');
    expect(appSource).toContain('size="small"');
    expect(appSource).toContain('label="重试"');
    expect(appSource).toContain('onPress={onRefresh}');
    expect(appSource).toContain('<DismissedBuiltinBooksCard');

    // refresh 尾部触发 refreshCloudPacks 的守卫只有 mountedRef，不在 requestId 守卫之内。
    expect(useLibrarySource).toContain(
      'if (mountedRef.current) {\n      void refreshCloudPacks();\n    }',
    );
    const refreshStart = useLibrarySource.indexOf('const refresh = useCallback(');
    const refreshEnd = useLibrarySource.indexOf('const updateJob = useCallback(');
    expect(refreshStart).toBeGreaterThan(-1);
    expect(refreshEnd).toBeGreaterThan(refreshStart);
    const refreshBody = useLibrarySource.slice(refreshStart, refreshEnd);
    const tailGuardIndex = refreshBody.lastIndexOf('if (mountedRef.current) {');
    const lastRequestGuardIndex = refreshBody.lastIndexOf(
      'booksRequestIdRef.current === requestId',
    );
    expect(tailGuardIndex).toBeGreaterThan(lastRequestGuardIndex);
    expect(refreshBody.slice(tailGuardIndex)).toContain('void refreshCloudPacks();');
  });
});
