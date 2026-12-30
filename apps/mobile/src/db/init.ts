/**
 * 本地数据库单例引导（VAN-239 / M3.5-A / T-VAN-373）。
 *
 * `_layout.tsx` 在首帧后 fire-and-forget 调用 `initMobileLocalDatabase()`：
 * - 进程内只打开一次 `glint.db`，并发调用共享同一个 Promise；
 * - 打开 → 冷启引导（迁移 + install id + Phase 1 首本示范书）→ 返回诊断快照；
 * - 初始化成功后，在下一事件循环 tick 非阻塞启动 Phase 2 后台分片入库
 *   （`seedRemainingDemoBooks`），绝不阻塞 `initMobileLocalDatabase()` 返回；
 * - 任何失败都收敛为失败快照，绝不向 UI 抛出、绝不影响 SplashScreen 收起。
 *
 * 失败隔离红线（M3.5-A / M-18）：
 * 引导失败（迁移失败，或数据库 `user_version` 高于客户端支持版本而被拒绝
 * 降级）时**绝不**把半成品驱动挂上单例：立即安全关闭该连接、保持
 * `activeDriver = null`、并把 `initPromise` 复位为空，让后续调用可以重试
 * 一次全新的冷启。这样 `getMobileDatabase()` 永远只返回「100% 完成迁移
 * 引导的健康驱动」，业务页面绝不会在残缺 schema 上写脏数据。
 */
import type { SqliteDriver } from './driver';
import {
  bootstrapLocalDatabaseSafe,
  seedRemainingDemoBooks,
  type BootstrapResult,
} from './bootstrap';
import { DEMO_BOOK_CATALOG } from './demo-packs';
import { openExpoSqliteDriver } from './expo-driver';

/** 初始化结果：成功携带驱动与快照，失败携带可读原因。 */
export type MobileDatabaseInitResult =
  | {
      readonly ok: true;
      readonly driver: SqliteDriver;
      readonly snapshot: Extract<BootstrapResult, { ok: true }>['snapshot'];
    }
  | { readonly ok: false; readonly error: string };

let initPromise: Promise<MobileDatabaseInitResult> | null = null;
let activeDriver: SqliteDriver | null = null;
let lastResult: MobileDatabaseInitResult | null = null;
let bootstrapResult: BootstrapResult | null = null;
/** 是否有一轮初始化真正在飞：用于区分「缓存的失败 Promise」与「进行中的初始化」。 */
let initInFlight = false;

// ---- Phase 2 后台种子单例状态（T-VAN-373）----
let backgroundSeedPromise: Promise<void> | null = null;
let backgroundSeedAbortController: AbortController | null = null;
const demoCatalogSeedListeners = new Set<() => void>();

/** 后台分批补种进度状态（独立于目录变更通知，避免开始 / 结束干扰批次去重测试）。 */
export interface BackgroundDemoSeedState {
  readonly active: boolean;
  readonly totalCount: number;
}

let backgroundDemoSeedState: BackgroundDemoSeedState = {
  active: false,
  totalCount: DEMO_BOOK_CATALOG.length,
};
const backgroundDemoSeedListeners = new Set<(state: BackgroundDemoSeedState) => void>();

function notifyBackgroundDemoSeedState(): void {
  for (const listener of [...backgroundDemoSeedListeners]) {
    try {
      listener(backgroundDemoSeedState);
    } catch {
      // 单个进度监听器异常绝不中断后台种子。
    }
  }
}

function setBackgroundDemoSeedActive(active: boolean): void {
  if (backgroundDemoSeedState.active === active) {
    return;
  }
  backgroundDemoSeedState = { active, totalCount: DEMO_BOOK_CATALOG.length };
  notifyBackgroundDemoSeedState();
}

/** 读取后台分批补种状态（active + 内置书目录总数）。 */
export function getBackgroundDemoSeedState(): BackgroundDemoSeedState {
  return backgroundDemoSeedState;
}

/** 订阅后台分批补种状态变化；返回取消订阅函数。 */
export function subscribeBackgroundDemoSeedState(
  listener: (state: BackgroundDemoSeedState) => void,
): () => void {
  backgroundDemoSeedListeners.add(listener);
  return () => {
    backgroundDemoSeedListeners.delete(listener);
  };
}

/** 快照遍历通知全部监听器；单个 listener 抛错吞掉，绝不影响其它监听器。 */
function notifyDemoCatalogSeedChanged(): void {
  for (const listener of [...demoCatalogSeedListeners]) {
    try {
      listener();
    } catch {
      // UI 监听器异常绝不中断后台种子通知。
    }
  }
}

/** 订阅 Phase 2 分批入库进度通知（书房/今日页无感实时刷新）；返回取消订阅函数。 */
export function subscribeDemoCatalogSeedChanged(listener: () => void): () => void {
  demoCatalogSeedListeners.add(listener);
  return () => {
    demoCatalogSeedListeners.delete(listener);
  };
}

/** 仅供测试：等待当前后台种子 Promise 结束；没有后台种子时立即 resolve。 */
export function waitForBackgroundDemoSeedForTest(): Promise<void> {
  return backgroundSeedPromise ?? Promise.resolve();
}

/** 在下一事件循环 tick 启动一次 Phase 2 后台分片入库（fire-and-forget，绝不 reject）。 */
function startBackgroundSeed(driver: SqliteDriver): void {
  // 先 abort 旧的 controller（如有），再创建新的，避免旧种子继续写库。
  backgroundSeedAbortController?.abort();
  const controller = new AbortController();
  backgroundSeedAbortController = controller;

  // 从创建起就让 backgroundSeedPromise 代表「后台种子实际完成（含所有 21 本
  // 入库与版本写入）或中止完成」：waitForBackgroundDemoSeedForTest() 必须等到
  // seedRemainingDemoBooks 真正结束才 resolve。timer 本身仍延后到下一事件循环
  // tick，保证刚完成 initMobileLocalDatabase() 后的同步紧接断言稳定。
  backgroundSeedPromise = new Promise<void>((resolve) => {
    const finish = (): void => {
      // 仅当仍是当前种子控制器时才复位 active：reset 或新种子接管后绝不误清状态。
      if (backgroundSeedAbortController === controller) {
        setBackgroundDemoSeedActive(false);
      }
      resolve();
    };
    setTimeout(() => {
      if (controller.signal.aborted) {
        finish();
        return;
      }
      // R3-M03：通知去重——底层每 4 本及全部完成时都会回调（收尾批次可能
      // 以相同的 seededSoFar 连续回调两次），只有计数真正增长才通知监听器，
      // 避免书架/今日页对同一进度快照重复刷新。`done: true` 契约保持不变。
      let lastNotifiedCount = 0;
      seedRemainingDemoBooks(driver, {
        signal: controller.signal,
        // N03：只有真正通过了「已完成」快速返回检查、确实要开始补种时才置
        // active=true；老设备已完成补种绝不闪现 0/21 进度条。
        onStarted: () => {
          if (backgroundSeedAbortController === controller && !controller.signal.aborted) {
            setBackgroundDemoSeedActive(true);
          }
        },
        onBatchCommitted: ({ seededSoFar }) => {
          // 旧批次通知身份守卫：已被取消或被新一轮种子接管的控制器绝不触发刷新。
          if (controller.signal.aborted || backgroundSeedAbortController !== controller) {
            return;
          }
          if (seededSoFar <= lastNotifiedCount) {
            return;
          }
          lastNotifiedCount = seededSoFar;
          notifyDemoCatalogSeedChanged();
        },
      }).then(
        () => finish(),
        () => {
          // N03-R2：异常中止时 bootstrap.ts 的 finally 已补发未通知的批次回调，
          // 书架刷新已在 onBatchCommitted 内完成；进入 finish() 前安全收尾复位进度态。
          finish();
        },
      );
    }, 0);
  });
}

async function runInit(): Promise<MobileDatabaseInitResult> {
  initInFlight = true;
  try {
    return await runInitInner();
  } finally {
    initInFlight = false;
  }
}

async function runInitInner(): Promise<MobileDatabaseInitResult> {
  let driver: SqliteDriver;
  try {
    driver = await openExpoSqliteDriver();
  } catch (error) {
    const result: MobileDatabaseInitResult = {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
    lastResult = result;
    return result;
  }

  // `bootstrapLocalDatabaseSafe` 契约上不 reject；这里仍然兜一层 try/catch，
  // 保证任何「安全」函数之外的意外异常也不会把半成品驱动挂上单例、更不会让
  // `initPromise` 永久停在 rejected 状态（那会让后续重试彻底失效）。
  let boot: BootstrapResult;
  try {
    boot = await bootstrapLocalDatabaseSafe(driver);
  } catch (error) {
    boot = {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      elapsedMs: 0,
    };
  }
  bootstrapResult = boot;
  if (!boot.ok) {
    // 迁移失败 / 版本过高被拒绝降级：驱动处于不可信状态，必须关掉，
    // 绝不让任何业务代码拿到只建了一半表的连接。
    // 同时中止任何残留的后台种子，绝不给失败驱动启动新的后台种子。
    backgroundSeedAbortController?.abort();
    backgroundSeedAbortController = null;
    backgroundSeedPromise = null;
    setBackgroundDemoSeedActive(false);
    activeDriver = null;
    await driver.close().catch(() => undefined);
    const result: MobileDatabaseInitResult = { ok: false, error: boot.error };
    lastResult = result;
    // 复位以便后续调用重试（下次会重新打开库并重跑引导）。
    initPromise = null;
    return result;
  }
  activeDriver = driver;
  // Phase 2 非阻塞启动：不影响 initMobileLocalDatabase() 的返回时机。
  startBackgroundSeed(driver);
  const result: MobileDatabaseInitResult = {
    ok: true,
    driver,
    snapshot: boot.snapshot,
  };
  lastResult = result;
  return result;
}

/**
 * 启动本地库初始化（幂等）。
 *
 * 返回的 Promise 永不 reject：调用方可以安全 `void` 掉它。
 * 引导失败后单例会被复位，再次调用会重新尝试冷启。
 */
export function initMobileLocalDatabase(): Promise<MobileDatabaseInitResult> {
  if (initPromise === null) {
    initPromise = runInit();
  }
  return initPromise;
}

/**
 * 显式重试本地库初始化（M01）。
 *
 * `initMobileLocalDatabase()` 会把首次打开失败的结果缓存住（避免每次渲染都重打
 * 原生模块）；业务层在检测到 `driver === null` 的「重试」路径必须走这里：
 * - 仅当当前没有健康驱动、最近一次结果是失败、且存在被缓存的失败 Promise、
 *   同时没有一轮初始化正在进行时，才清掉缓存的失败 Promise 并重新初始化；
 * - 若初始化正在进行中（如首帧冷启尚未返回），复用同一个进行中的 Promise；
 * - 业务代码绝不调用 `resetMobileDatabaseSingletonForTest`。
 */
export function retryMobileLocalDatabaseInit(): Promise<MobileDatabaseInitResult> {
  if (
    activeDriver === null &&
    lastResult !== null &&
    !lastResult.ok &&
    initPromise !== null &&
    !initInFlight
  ) {
    initPromise = null;
  }
  return initMobileLocalDatabase();
}

/** 取已初始化的驱动；尚未初始化完成返回 null（UI 用它做非阻塞降级）。 */
export function getMobileDatabase(): SqliteDriver | null {
  return activeDriver;
}

/** 读取最近一次初始化结果（诊断面板 / 测试用）。 */
export function getMobileDatabaseInitResult(): MobileDatabaseInitResult | null {
  return lastResult;
}

/** 读取最近一次冷启引导的原始结果（含耗时 / 种子版本）。 */
export function getBootstrapResult(): BootstrapResult | null {
  return bootstrapResult;
}

/** 仅供测试 / 探针：重置单例状态（不会关闭已打开连接）。 */
export function resetMobileDatabaseSingletonForTest(): void {
  // 中止后台种子并复位其单例状态，绝不往已关连接写数据。
  backgroundSeedAbortController?.abort();
  backgroundSeedAbortController = null;
  backgroundSeedPromise = null;
  // 强制复位后台补种进度并通知订阅者（即便此前已为 false 也显式广播一次）。
  backgroundDemoSeedState = { active: false, totalCount: DEMO_BOOK_CATALOG.length };
  notifyBackgroundDemoSeedState();
  // 清理订阅监听器集合；此前返回的取消订阅函数仍可安全调用（delete 幂等）。
  backgroundDemoSeedListeners.clear();
  demoCatalogSeedListeners.clear();
  initPromise = null;
  activeDriver = null;
  lastResult = null;
  bootstrapResult = null;
  initInFlight = false;
}
