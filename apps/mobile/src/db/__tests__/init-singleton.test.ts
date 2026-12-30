/**
 * 本地库单例初始化（VAN-239）。
 *
 * `init.ts` 依赖 `expo-sqlite` 的原生模块，无法在 Node 测试里真实打开。
 * 这里通过 `vi.mock` 把它替换成 `node:sqlite` 驱动，验证：
 * - 并发调用共享同一个 Promise（只打开一次库）；
 * - 成功 / 失败都被收敛成结果对象，永不 reject（保证不阻塞 UI）；
 * - 拿到驱动后可以直接读库验证引导真的跑完。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../driver';

const holders = vi.hoisted(() => ({
  open: null as null | (() => Promise<SqliteDriver>),
  calls: 0,
}));

const bootstrapHolders = vi.hoisted(() => ({
  impl: null as null | ((driver: SqliteDriver) => Promise<unknown>),
  seedImpl: null as null | ((
    driver: SqliteDriver,
    options?: {
      readonly onBatchCommitted?: (progress: {
        readonly seededSoFar: number;
        readonly completedIndex: number;
        readonly totalCatalogCount: number;
        readonly done: boolean;
      }) => void;
    },
  ) => Promise<unknown>),
}));

vi.mock('../bootstrap', async () => {
  const actual = await vi.importActual<typeof import('../bootstrap')>('../bootstrap');
  return {
    ...actual,
    bootstrapLocalDatabaseSafe: async (driver: SqliteDriver) => {
      if (bootstrapHolders.impl !== null) {
        return bootstrapHolders.impl(driver);
      }
      return actual.bootstrapLocalDatabaseSafe(driver);
    },
    seedRemainingDemoBooks: (
      driver: SqliteDriver,
      options?: Parameters<typeof actual.seedRemainingDemoBooks>[1],
    ) =>
      bootstrapHolders.seedImpl !== null
        ? bootstrapHolders.seedImpl(driver, options)
        : actual.seedRemainingDemoBooks(driver, options),
  };
});

vi.mock('../expo-driver', () => ({
  GLINT_DB_NAME: 'glint.db',
  openExpoSqliteDriver: async (): Promise<SqliteDriver> => {
    holders.calls += 1;
    if (holders.open === null) {
      throw new Error('测试未注入 open 实现');
    }
    return holders.open();
  },
}));

const {
  getBackgroundDemoSeedState,
  getBootstrapResult,
  getMobileDatabase,
  getMobileDatabaseInitResult,
  initMobileLocalDatabase,
  resetMobileDatabaseSingletonForTest,
  retryMobileLocalDatabaseInit,
  subscribeBackgroundDemoSeedState,
  subscribeDemoCatalogSeedChanged,
  waitForBackgroundDemoSeedForTest,
} = await import('../init');
const { APP_META_KEYS, readAppMeta } = await import('../app-meta');
const { openNodeSqliteTestDriver, currentPid, loadNodeFs, loadNodeOs } = await import(
  './node-sqlite-driver'
);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function removeTempDb(path: string): void {
  loadNodeFs().rmSync(path, { force: true });
  loadNodeFs().rmSync(`${path}-wal`, { force: true });
  loadNodeFs().rmSync(`${path}-shm`, { force: true });
}

afterEach(() => {
  resetMobileDatabaseSingletonForTest();
  holders.open = null;
  holders.calls = 0;
  bootstrapHolders.impl = null;
  bootstrapHolders.seedImpl = null;
});

function tempDbPath(): string {
  return `${loadNodeOs().tmpdir()}/glint-init-test-${currentPid()}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}.db`;
}

describe('initMobileLocalDatabase', () => {
  it('并发调用只打开一次库，全部拿到同一驱动与同一快照', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    try {
      const [a, b, c] = await Promise.all([
        initMobileLocalDatabase(),
        initMobileLocalDatabase(),
        initMobileLocalDatabase(),
      ]);
      expect(holders.calls).toBe(1);
      expect(a.ok).toBe(true);
      expect(b).toBe(a);
      expect(c).toBe(a);
      if (!a.ok) {
        throw new Error(`初始化失败：${a.error}`);
      }
      expect(a.snapshot.seededBookCount).toBe(1);
      expect(a.snapshot.schemaVersion).toBe(4);
      expect(getMobileDatabase()).toBe(driver);
      expect(getMobileDatabaseInitResult()).toBe(a);
      const boot = getBootstrapResult();
      expect(boot?.ok).toBe(true);
      // 驱动真的可用：能查到 1 本书。
      const books = await driver.getAll<{ id: string }>('SELECT id FROM books ORDER BY id');
      expect(books).toHaveLength(1);
    } finally {
      resetMobileDatabaseSingletonForTest();
      await driver.close();
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('打开库失败时返回 ok:false，不抛错、不缓存成功状态', async () => {
    holders.open = async () => {
      throw new Error('原生模块不可用');
    };
    const first = await initMobileLocalDatabase();
    expect(first).toEqual({ ok: false, error: 'Error: 原生模块不可用' });
    expect(holders.calls).toBe(1);
    expect(getMobileDatabase()).toBeNull();
    expect(getBootstrapResult()).toBeNull();
    // 已缓存的失败结果再次调用不重复打开。
    expect(await initMobileLocalDatabase()).toBe(first);
    expect(holders.calls).toBe(1);
  });

  it('引导失败（迁移损坏）时关闭驱动、不挂单例，并允许后续重试', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    // 预置冲突表让 V1 迁移失败。
    await driver.exec('CREATE TABLE books (id TEXT PRIMARY KEY NOT NULL);');
    holders.open = async () => driver;
    try {
      const result = await initMobileLocalDatabase();
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error).toContain('already exists');
      // M-18 红线：半成品驱动绝不挂单例，连接必须被安全关闭。
      expect(getMobileDatabase()).toBeNull();
      const boot = getBootstrapResult();
      expect(boot?.ok).toBe(false);
      // 驱动已关闭：任何 SQL 都会明确报错，而不是在残缺 schema 上继续写。
      await expect(driver.getFirst('SELECT 1')).rejects.toThrow(/已关闭/);
      // 单例已复位：再次调用会重新打开一个新连接并重新尝试引导。
      const second = await initMobileLocalDatabase();
      expect(second.ok).toBe(false);
      expect(holders.calls).toBe(2);
      expect(getMobileDatabase()).toBeNull();
    } finally {
      await driver.close().catch(() => undefined);
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('bootstrap 意外 reject 时也收敛为 ok:false，且不挂半成品驱动', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    // 用 user_version 高于支持版本触发拒绝降级（走真实 bootstrap 失败路径）。
    await driver.exec('PRAGMA user_version = 99;');
    try {
      const result = await initMobileLocalDatabase();
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error).toContain('拒绝降级');
      expect(getMobileDatabase()).toBeNull();
      await expect(driver.getFirst('SELECT 1')).rejects.toThrow(/已关闭/);
    } finally {
      await driver.close().catch(() => undefined);
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('bootstrap 意外 reject 时也收敛为 ok:false 且关闭驱动（M-18 兜底）', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    bootstrapHolders.impl = async () => {
      throw new Error('引导过程中的意外崩溃');
    };
    try {
      const result = await initMobileLocalDatabase();
      // 永不 reject：调用方可以安全 void。
      expect(result).toEqual({ ok: false, error: 'Error: 引导过程中的意外崩溃' });
      expect(getMobileDatabase()).toBeNull();
      await expect(driver.getFirst('SELECT 1')).rejects.toThrow(/已关闭/);
      // initPromise 已复位：再次调用会重新打开并重试。
      holders.open = async () => {
        throw new Error('第二次也不再打开');
      };
      const retry = await initMobileLocalDatabase();
      expect(retry.ok).toBe(false);
      expect(holders.calls).toBe(2);
    } finally {
      await driver.close().catch(() => undefined);
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('reset 后可重新初始化（如用户手动重试）', async () => {    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    try {
      const first = await initMobileLocalDatabase();
      expect(first.ok).toBe(true);
      resetMobileDatabaseSingletonForTest();
      expect(getMobileDatabase()).toBeNull();
      const second = await initMobileLocalDatabase();
      expect(second.ok).toBe(true);
      expect(holders.calls).toBe(2);
      if (!first.ok || !second.ok) {
        throw new Error('初始化失败');
      }
      // 第二次是幂等冷启：不再新导入。
      expect(second.snapshot.clientInstallId).toBe(first.snapshot.clientInstallId);
      expect(second.snapshot.seededBookCount).toBe(0);
    } finally {
      resetMobileDatabaseSingletonForTest();
      await driver.close();
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('初始化成功后后台种子分批入库完成：21 本 / 1135 题 / catalog 版本 v4，并触发订阅通知', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    let seedChangedCalls = 0;
    let cancelledAfterFirstCalls = 0;
    const unsubscribeAll = subscribeDemoCatalogSeedChanged(() => {
      seedChangedCalls += 1;
    });
    let unsubscribeOnce: (() => void) | null = null;
    unsubscribeOnce = subscribeDemoCatalogSeedChanged(() => {
      cancelledAfterFirstCalls += 1;
      // 第一次通知后立即取消订阅：后续分批通知不应再触达该监听器。
      unsubscribeOnce?.();
    });
    try {
      const first = await initMobileLocalDatabase();
      expect(first.ok).toBe(true);
      if (!first.ok) {
        throw new Error(`初始化失败：${first.error}`);
      }
      // Phase 1 返回时只入库目录第 0 本《关键对话》。
      expect(first.snapshot.seededBookCount).toBe(1);
      const booksRightAfterInit = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM books WHERE archived = 0',
      );
      expect(booksRightAfterInit?.count).toBe(1);

      await waitForBackgroundDemoSeedForTest();
      const books = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM books WHERE archived = 0',
      );
      const questions = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM questions WHERE archived = 0',
      );
      expect(books?.count).toBe(21);
      expect(questions?.count).toBe(1135);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBe('v4');
      expect(seedChangedCalls).toBeGreaterThan(1);
      // 取消订阅后不再收到后续通知。
      expect(cancelledAfterFirstCalls).toBe(1);
    } finally {
      unsubscribeOnce?.();
      unsubscribeAll();
      resetMobileDatabaseSingletonForTest();
      await driver.close();
      removeTempDb(path);
    }
  }, 30_000);

  it('reset 中止后台种子：不写 catalog 版本、不继续落库且不向已关闭驱动残留写入', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    let closedSqlCalls = 0;
    let closed = false;
    const trackedDriver: SqliteDriver = new Proxy(driver, {
      get(target, prop, receiver) {
        if (
          closed &&
          (prop === 'exec' ||
            prop === 'run' ||
            prop === 'getFirst' ||
            prop === 'getAll' ||
            prop === 'withTransaction')
        ) {
          closedSqlCalls += 1;
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    holders.open = async () => trackedDriver;
    try {
      const init = await initMobileLocalDatabase();
      expect(init.ok).toBe(true);
      expect(holders.calls).toBe(1);

      // 等后台种子确实开始分片入库（books > 1）后立即复位。
      const deadline = Date.now() + 3_000;
      let booksBeforeReset = 0;
      while (Date.now() < deadline) {
        const row = await driver.getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM books');
        booksBeforeReset = row?.count ?? 0;
        if (booksBeforeReset > 1) {
          break;
        }
        await delay(5);
      }
      expect(booksBeforeReset).toBeGreaterThan(1);

      resetMobileDatabaseSingletonForTest();
      expect(getMobileDatabase()).toBeNull();
      // 复位后后台种子 Promise 已清空：等待函数应立即 resolve。
      await waitForBackgroundDemoSeedForTest();

      // 复位后在途的一本收尾即停：不写 catalog 版本，书数也不再增长。
      await delay(120);
      const booksAfterReset = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM books',
      );
      expect(booksAfterReset?.count ?? 0).toBeLessThan(21);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBeNull();

      await delay(80);
      const booksLater = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM books',
      );
      expect(booksLater?.count).toBe(booksAfterReset?.count);

      // 关闭驱动后再等一个事件循环：绝不能有向已关闭驱动残留的 SQL 调用。
      closed = true;
      await trackedDriver.close();
      await delay(80);
      expect(closedSqlCalls).toBe(0);
      await expect(driver.getFirst('SELECT 1')).rejects.toThrow(/已关闭/);
    } finally {
      resetMobileDatabaseSingletonForTest();
      await driver.close().catch(() => undefined);
      removeTempDb(path);
    }
  }, 30_000);

  it('后台补种进度状态独立发布：确认需要补种后 active=true，完成复位 false，totalCount=21 且 reset 强制广播', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    const states: Array<{ readonly active: boolean; readonly totalCount: number }> = [];
    const unsubscribeState = subscribeBackgroundDemoSeedState((state) => {
      states.push(state);
    });
    try {
      const init = await initMobileLocalDatabase();
      expect(init.ok).toBe(true);
      // N03：onStarted 在通过「已完成」检查后才回调，因此 active=true 出现在下一个事件循环 tick。
      await vi.waitFor(() => {
        expect(getBackgroundDemoSeedState()).toEqual({ active: true, totalCount: 21 });
      });
      await waitForBackgroundDemoSeedForTest();
      expect(getBackgroundDemoSeedState()).toEqual({ active: false, totalCount: 21 });
      expect(states.some((state) => state.active)).toBe(true);
      expect(states[states.length - 1]).toEqual({ active: false, totalCount: 21 });

      const beforeReset = states.length;
      resetMobileDatabaseSingletonForTest();
      expect(getBackgroundDemoSeedState()).toEqual({ active: false, totalCount: 21 });
      expect(states.length).toBe(beforeReset + 1);
      expect(states[states.length - 1]).toEqual({ active: false, totalCount: 21 });
    } finally {
      unsubscribeState();
      resetMobileDatabaseSingletonForTest();
      await driver.close().catch(() => undefined);
      removeTempDb(path);
    }
  }, 30_000);

  it('M01：首次打开失败后 retryMobileLocalDatabaseInit 清掉失败缓存并重新初始化成功', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    let attempt = 0;
    holders.open = async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('首次原生模块暂不可用');
      }
      return driver;
    };
    try {
      const first = await initMobileLocalDatabase();
      expect(first).toEqual({ ok: false, error: 'Error: 首次原生模块暂不可用' });
      // 原有失败缓存契约保持不变：直接再次调用 initMobileLocalDatabase 不重复打开。
      expect(await initMobileLocalDatabase()).toBe(first);
      expect(holders.calls).toBe(1);

      // 显式重试接口：清掉已失败的 initPromise 后重新初始化，挂上健康驱动。
      const retried = await retryMobileLocalDatabaseInit();
      expect(retried.ok).toBe(true);
      expect(holders.calls).toBe(2);
      expect(getMobileDatabase()).toBe(driver);
      if (!retried.ok) {
        throw new Error('重试仍未成功');
      }
      expect(retried.snapshot.schemaVersion).toBe(4);
      const second = await retryMobileLocalDatabaseInit();
      expect(second).toBe(retried);
      expect(holders.calls).toBe(2);
    } finally {
      resetMobileDatabaseSingletonForTest();
      await driver.close().catch(() => undefined);
      removeTempDb(path);
    }
  });

  it('M01：初始化进行中调用 retryMobileLocalDatabaseInit 复用同一个 Promise，不重复打开', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    let releaseOpen: () => void = () => undefined;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    holders.open = async () => {
      await openGate;
      return driver;
    };
    try {
      const first = initMobileLocalDatabase();
      const retried = retryMobileLocalDatabaseInit();
      expect(retried).toBe(first);
      releaseOpen();
      const result = await first;
      expect(result.ok).toBe(true);
      expect(holders.calls).toBe(1);
      expect(getMobileDatabase()).toBe(driver);
    } finally {
      releaseOpen();
      resetMobileDatabaseSingletonForTest();
      await driver.close().catch(() => undefined);
      removeTempDb(path);
    }
  }, 15_000);

  it('N03：已完成 v4 补种的老设备冷启不激活后台补种进度条', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    try {
      // 首次冷启完整跑完 Phase 1 + Phase 2，写入 v4 catalog 版本。
      const first = await initMobileLocalDatabase();
      expect(first.ok).toBe(true);
      await waitForBackgroundDemoSeedForTest();
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksCatalogSeedVersion)).toBe('v4');
      expect(getBackgroundDemoSeedState()).toEqual({ active: false, totalCount: 21 });

      resetMobileDatabaseSingletonForTest();
      const states: Array<{ readonly active: boolean; readonly totalCount: number }> = [];
      const unsubscribeState = subscribeBackgroundDemoSeedState((state) => {
        states.push(state);
      });
      try {
        // 老设备再次冷启：seedRemainingDemoBooks 走已完成快速返回，不回调 onStarted。
        const again = await initMobileLocalDatabase();
        expect(again.ok).toBe(true);
        await waitForBackgroundDemoSeedForTest();
        expect(getBackgroundDemoSeedState()).toEqual({ active: false, totalCount: 21 });
        expect(states.some((state) => state.active)).toBe(false);
      } finally {
        unsubscribeState();
      }
    } finally {
      resetMobileDatabaseSingletonForTest();
      await driver.close().catch(() => undefined);
      removeTempDb(path);
    }
  }, 30_000);

  it('Phase 2 通知去重：相同 seededSoFar 连续回调两次只通知监听器 1 次（R3-M03）', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    // mock seedRemainingDemoBooks：收尾批次以相同 seededSoFar 连续回调
    // （done:false 与 done:true），模拟真实底层「最后一批 4 本 + 收尾 done」形态。
    bootstrapHolders.seedImpl = async (_mockDriver, options) => {
      const onBatchCommitted = options?.onBatchCommitted;
      onBatchCommitted?.({
        seededSoFar: 4,
        completedIndex: 3,
        totalCatalogCount: 21,
        done: false,
      });
      onBatchCommitted?.({
        seededSoFar: 4,
        completedIndex: 3,
        totalCatalogCount: 21,
        done: true,
      });
      return { seededBookCount: 4, elapsedMs: 0 };
    };
    let notified = 0;
    const unsubscribe = subscribeDemoCatalogSeedChanged(() => {
      notified += 1;
    });
    try {
      const init = await initMobileLocalDatabase();
      expect(init.ok).toBe(true);
      await waitForBackgroundDemoSeedForTest();
      // 两次底层回调中第二次（seededSoFar 未增长）必须被去重，监听器只收到 1 次。
      expect(notified).toBe(1);
    } finally {
      unsubscribe();
      resetMobileDatabaseSingletonForTest();
      await driver.close().catch(() => undefined);
      removeTempDb(path);
    }
  });

  it('N03-R2：后台补种中途异常中止时，已入库书目仍触发书架刷新通知且进度态复位', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    let failArmed = false;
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
    holders.open = async () => flakyDriver;
    let notified = 0;
    const unsubscribe = subscribeDemoCatalogSeedChanged(() => {
      notified += 1;
    });
    try {
      const init = await initMobileLocalDatabase();
      expect(init.ok).toBe(true);
      // Phase 1 完成（books=1）；后台种子在下一事件循环 tick 启动前武装故障：
      // 第 1 本补种成功（books=2）后，下一本事务抛错，触发异常补发通知。
      failArmed = true;
      await waitForBackgroundDemoSeedForTest();
      expect(notified).toBeGreaterThanOrEqual(1);
      expect(getBackgroundDemoSeedState()).toEqual({ active: false, totalCount: 21 });
      const row = await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM books');
      expect(row?.n ?? 0).toBe(2);
    } finally {
      unsubscribe();
      resetMobileDatabaseSingletonForTest();
      await driver.close().catch(() => undefined);
      removeTempDb(path);
    }
  }, 30_000);
});
