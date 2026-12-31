import * as Font from 'expo-font';
import type { TextStyle } from 'react-native';

import {
  addReaderCustomFont,
  getReaderCustomFonts,
  removeReaderCustomFont,
  resetReaderFontFamilyIfSelected,
  type ReaderCustomFont,
  type ReaderFontFamily,
  type ReaderPreferences,
} from '../db/app-meta';
import type { SqliteDriver } from '../db/driver';
import { saveReaderPreferences } from '../db/reader-store';
import { readerFontStyle } from '../probe/reader-font';
import {
  deleteCustomReaderFontFile,
  getCustomReaderFontFamily,
  importReaderFont,
  loadCustomReaderFont,
  probeCustomReaderFontGlyphSupport,
} from './reader-font-import';

export const READER_FONT_OPTIONS = [
  { id: 'system', label: '系统' },
  { id: 'song', label: '宋体' },
  { id: 'kai', label: '楷体' },
  { id: 'fangsong', label: '仿宋' },
] as const;

const LAZY_FONT_FAMILIES = {
  kai: 'GlintReaderKaiRegular',
  fangsong: 'GlintReaderFangSongRegular',
} as const;

type LazyReaderFont = keyof typeof LAZY_FONT_FAMILIES;

export function customReaderFontId(id: string): `custom:${string}` {
  return `custom:${id}`;
}

export function readerBodyFontStyle(id: ReaderFontFamily): TextStyle {
  if (id === 'song') {
    return { ...readerFontStyle('serif'), fontWeight: 'normal', fontStyle: 'normal' };
  }
  const family = id === 'system'
    ? undefined
    : id === 'kai' || id === 'fangsong'
      ? LAZY_FONT_FAMILIES[id]
      : getCustomReaderFontFamily(id.slice('custom:'.length));
  return { fontFamily: family, fontWeight: 'normal', fontStyle: 'normal' };
}

async function loadBundledFont(id: LazyReaderFont): Promise<void> {
  const family = LAZY_FONT_FAMILIES[id];
  if (Font.isLoaded(family)) return;
  // Metro 打包两份本地资源，只有请求对应档位时才解析并注册。
  const asset: number = id === 'kai'
    ? require('../../assets/fonts/GlintReaderKai-Regular.ttf')
    : require('../../assets/fonts/GlintReaderFangSong-Regular.ttf');
  await Font.loadAsync({ [family]: asset });
}

/** 查询内置楷体 / 仿宋是否已完成原生加载（供设置页 Aa 面板字体真预览）。 */
export function isBundledReaderFontLoaded(id: 'kai' | 'fangsong'): boolean {
  return Font.isLoaded(LAZY_FONT_FAMILIES[id]);
}

/** 按需预载内置楷体 / 仿宋（串行调用由调用方保证；失败由调用方静默处理）。 */
export async function preloadBundledReaderFont(id: 'kai' | 'fangsong'): Promise<void> {
  await loadBundledFont(id);
}

/**
 * 表意空格（U+3000）字形能力缓存（VAN-435）。
 *
 * - 4 档内置字体（`system` / `song` / `kai` / `fangsong`）恒返回 `true`：
 *   系统字体与内置宋体 / 楷体 / 仿宋均覆盖 U+3000；
 * - 自定义字体为异步探测结果；未探测、探测失败或解析异常一律保守返回 `false`，
 *   渲染层据此做透明兜底，防止自定义字体缺字时出现豆腐块。
 */
const ideographicSpaceSupport = new Map<ReaderFontFamily, boolean>();
const customFontRecords = new Map<ReaderFontFamily, ReaderCustomFont>();

function isBuiltinReaderFontFamily(family: ReaderFontFamily): boolean {
  return !family.startsWith('custom:');
}

function rememberCustomReaderFont(font: ReaderCustomFont): void {
  customFontRecords.set(customReaderFontId(font.id), font);
}

/** 同步查询字体是否支持 U+3000 表意空格（内置恒 true，自定义未探测保守 false）。 */
export function doesReaderFontSupportIdeographicSpace(family: ReaderFontFamily): boolean {
  if (isBuiltinReaderFontFamily(family)) {
    return true;
  }
  return ideographicSpaceSupport.get(family) ?? false;
}

/** 异步探测并缓存自定义字体的 U+3000 字形能力；内置字体直接返回 `true`。 */
export async function probeReaderFontIdeographicSpace(family: ReaderFontFamily): Promise<boolean> {
  if (isBuiltinReaderFontFamily(family)) {
    return true;
  }
  const font = customFontRecords.get(family);
  if (font === undefined) {
    return ideographicSpaceSupport.get(family) ?? false;
  }
  const supported = await probeCustomReaderFontGlyphSupport(font, 0x3000);
  ideographicSpaceSupport.set(family, supported);
  return supported;
}

/** 记录自定义字体元数据并等待 U+3000 能力探测完成（M6-READER-TYPO 返修 1）：
 * 切换 `selected` 前必须拿到真实探测结果，保证首帧渲染即与测量层几何同构；
 * 探测失败一律按 `false`（保守走透明兜底），绝不让字体选择失败。
 */
async function prepareCustomReaderFontGlyphSupport(font: ReaderCustomFont): Promise<void> {
  rememberCustomReaderFont(font);
  await probeReaderFontIdeographicSpace(customReaderFontId(font.id)).catch(() => false);
}

export interface ReaderFontsState {
  readonly selected: ReaderFontFamily;
  readonly pending: ReaderFontFamily | null;
  readonly fonts: readonly ReaderCustomFont[];
  readonly importing: boolean;
  readonly deleting: readonly string[];
}

export const INITIAL_READER_FONTS: ReaderFontsState = {
  selected: 'system',
  pending: null,
  fonts: [],
  importing: false,
  deleting: [],
};

const MISSING_FONT_COPY = '这款字体暂时无法使用，已切回系统字体';

// 原生加载可并行。只有已就绪的请求进入写入队列，避免跨越删除或覆盖更新的选择。
const fontWriteQueues = new WeakMap<SqliteDriver, Promise<unknown>>();

function writeReaderFont<T>(driver: SqliteDriver, work: () => Promise<T>): Promise<T> {
  const queue = fontWriteQueues.get(driver) ?? Promise.resolve();
  const result = queue.then(work);
  fontWriteQueues.set(driver, result.catch(() => undefined));
  return result;
}

/**
 * `applyExternalFamily` 的显式三态结果（M05-R2-01）：
 * - `applied`：当前请求已完成原生加载并同步内存态；
 * - `superseded`：过程被更新选择 / 控制器销毁抢占，绝不回滚库；
 * - `failed`：原生字体加载明确失败，需要调用方把库回写为已确认值并回滚阅读器。
 */
export type ReaderFontApplyResult = 'applied' | 'superseded' | 'failed';

/**
 * 驱动级字体代次协调器（M05-R2-01 / M05-R2-02）：
 * 同一 `SqliteDriver` 跨设置页重开、设置页与阅读器 Aa 面板共享最新代次与已确认状态。
 */
interface DriverFontCoordinator {
  /** 单调递增代次：设置页新提交与阅读器 Aa 接管选择时推进，令残留旧请求过期。 */
  generation: number;
  /** 最近一次确认生效的字体（热同步成功或成功落库回落）。 */
  confirmedFamily: ReaderFontFamily | null;
  /** 最近一次实际写入数据库、尚未确认热同步的字体（与 confirmedFamily 不同即存在待清理脏值）。 */
  pendingPersistedFamily: ReaderFontFamily | null;
}

const driverFontCoordinators = new WeakMap<SqliteDriver, DriverFontCoordinator>();

function getDriverFontCoordinator(driver: SqliteDriver): DriverFontCoordinator {
  let coordinator = driverFontCoordinators.get(driver);
  if (coordinator === undefined) {
    coordinator = {
      generation: 0,
      confirmedFamily: null,
      pendingPersistedFamily: null,
    };
    driverFontCoordinators.set(driver, coordinator);
  }
  return coordinator;
}

/**
 * 推进 driver 级字体选择代次并返回新代次编号。
 *
 * 设置页一次新的字体提交、阅读器 Aa 的 `select` / `importFont` / `deleteFont`
 * 在真正接管字体选择时均调用此函数，确保旧设置页卸载后残留的慢异步请求
 * 必然被判定为 `superseded`，绝不再覆盖新选择。
 */
export function beginReaderFontSelection(driver: SqliteDriver): number {
  const coordinator = getDriverFontCoordinator(driver);
  coordinator.generation += 1;
  return coordinator.generation;
}

/**
 * 持久化正文字体偏好（设置页直切与阅读器共用同一条串行队列，绝不并发交错写库）。
 */
export function saveReaderFontPreference(
  driver: SqliteDriver,
  fontFamily: ReaderFontFamily,
): Promise<ReaderPreferences> {
  return writeReaderFont(driver, () => saveReaderPreferences(driver, { fontFamily }));
}

/**
 * 设置页一次内置字体选择的提交编排（M05）：
 * 1. 在 `writeReaderFont` 串行队列中落库（任务体开头即检查是否仍是当前请求）；
 * 2. 等待已打开阅读器热同步结果；阅读器原生加载明确返回 `false` 时把库回写到
 *    `confirmedFamily` 并回滚阅读器；
 * 3. 落库抛错时回滚阅读器到 `confirmedFamily`；
 * 4. 每个关键节点都通过 `isCurrent()` 校验请求代次：被新请求抢占后一律返回
 *    `reason: 'superseded'`，绝不写旧值、绝不回滚阅读器、绝不覆盖新请求。
 */
export interface ReaderFontSelectionCommitInput {
  readonly driver: SqliteDriver;
  readonly next: ReaderFontFamily;
  readonly confirmedFamily: ReaderFontFamily;
  readonly applyToReader: (
    family: ReaderFontFamily,
  ) =>
    | void
    | boolean
    | ReaderFontApplyResult
    | Promise<void | boolean | ReaderFontApplyResult>;
  /** 当前选择请求是否仍有效（默认恒真）；被连续点选抢占时返回 false。 */
  readonly isCurrent?: () => boolean;
}

export type ReaderFontSelectionCommitResult =
  | { readonly ok: true; readonly fontFamily: ReaderFontFamily }
  | {
      readonly ok: false;
      readonly fontFamily: ReaderFontFamily;
      readonly reason: 'save' | 'load' | 'superseded';
    };

export async function commitReaderFontSelection(
  input: ReaderFontSelectionCommitInput,
): Promise<ReaderFontSelectionCommitResult> {
  const coordinator = getDriverFontCoordinator(input.driver);
  // M05-R2-02：跨设置页重开时，前序请求已把 `pendingPersistedFamily` 写进库但尚未
  // 确认生效；此时调用方重读库拿到的正是这个未确认脏值，绝不能把它提升为回滚基准。
  const effectiveConfirmedFamily: ReaderFontFamily =
    coordinator.pendingPersistedFamily !== null &&
    coordinator.confirmedFamily !== null &&
    input.confirmedFamily === coordinator.pendingPersistedFamily
      ? coordinator.confirmedFamily
      : input.confirmedFamily;
  if (coordinator.pendingPersistedFamily === null) {
    coordinator.confirmedFamily = input.confirmedFamily;
  }
  // 每次新提交推进 driver 级代次；旧设置页 / 旧阅读器请求即使外部 isCurrent
  // 仍为 true（解绑 mountedRef），也会被 driver 级代次双校验判定为过期。
  const driverToken = beginReaderFontSelection(input.driver);
  const checkCurrent = (): boolean =>
    (input.isCurrent ?? (() => true))() && coordinator.generation === driverToken;
  const supersededResult = (): ReaderFontSelectionCommitResult => ({
    ok: false,
    fontFamily: effectiveConfirmedFamily,
    reason: 'superseded',
  });
  const rollbackReader = async (family: ReaderFontFamily): Promise<void> => {
    try {
      await input.applyToReader(family);
    } catch {
      // 回滚阅读器失败不覆盖主失败结果。
    }
  };
  /**
   * M05-R2-02：本次写库失败且自身仍是当前代次时，若库中存在前序未确认的脏写入
   * （例如 `kai` 已写库、加载未完，紧接着 `fangsong` 写库抛错），在串行队列中
   * 尽力补写回 `effectiveConfirmedFamily`；补写失败不掩盖主 `save` 失败结果。
   */
  const rollbackDirtyPersistedWrite = async (): Promise<void> => {
    const dirtyFamily = coordinator.pendingPersistedFamily;
    if (dirtyFamily === null) {
      return;
    }
    if (dirtyFamily === effectiveConfirmedFamily) {
      coordinator.pendingPersistedFamily = null;
      return;
    }
    try {
      await writeReaderFont(input.driver, async () => {
        if (!checkCurrent()) {
          return;
        }
        const prefs = await saveReaderPreferences(input.driver, {
          fontFamily: effectiveConfirmedFamily,
        });
        coordinator.pendingPersistedFamily =
          prefs.fontFamily === effectiveConfirmedFamily ? null : prefs.fontFamily;
      });
    } catch {
      // 补写失败不掩盖主 'save' 失败结果。
    }
  };
  /**
   * 确属当前请求的加载失败才回写库并回滚阅读器：
   * 回写任务体内、回写完成后都要再次核验 `checkCurrent()`。
   */
  const rollbackLoadFailure = async (): Promise<ReaderFontSelectionCommitResult> => {
    let wroteBack = false;
    try {
      await writeReaderFont(input.driver, async () => {
        if (!checkCurrent()) {
          return;
        }
        await saveReaderPreferences(input.driver, { fontFamily: effectiveConfirmedFamily });
        coordinator.pendingPersistedFamily = null;
        wroteBack = true;
      });
    } catch {
      if (!checkCurrent()) {
        return supersededResult();
      }
      await rollbackReader(effectiveConfirmedFamily);
      if (!checkCurrent()) {
        return supersededResult();
      }
      return { ok: false, fontFamily: effectiveConfirmedFamily, reason: 'load' };
    }
    if (!wroteBack || !checkCurrent()) {
      return supersededResult();
    }
    coordinator.confirmedFamily = effectiveConfirmedFamily;
    await rollbackReader(effectiveConfirmedFamily);
    if (!checkCurrent()) {
      return supersededResult();
    }
    return { ok: false, fontFamily: effectiveConfirmedFamily, reason: 'load' };
  };

  let savedFamily: ReaderFontFamily;
  try {
    const saved = await writeReaderFont(input.driver, async () => {
      if (!checkCurrent()) {
        return null;
      }
      const prefs = await saveReaderPreferences(input.driver, { fontFamily: input.next });
      coordinator.pendingPersistedFamily = prefs.fontFamily;
      return prefs;
    });
    if (saved === null) {
      return supersededResult();
    }
    savedFamily = saved.fontFamily;
  } catch {
    if (!checkCurrent()) {
      return supersededResult();
    }
    await rollbackDirtyPersistedWrite();
    if (!checkCurrent()) {
      return supersededResult();
    }
    await rollbackReader(effectiveConfirmedFamily);
    if (!checkCurrent()) {
      return supersededResult();
    }
    return { ok: false, fontFamily: effectiveConfirmedFamily, reason: 'save' };
  }
  if (!checkCurrent()) {
    return supersededResult();
  }
  if (savedFamily !== input.next) {
    // 落库后回落（如自定义字体已失效回落 system）：以库为准同步阅读器。
    if (!checkCurrent()) {
      return supersededResult();
    }
    await rollbackReader(savedFamily);
    if (!checkCurrent()) {
      return supersededResult();
    }
    coordinator.pendingPersistedFamily = null;
    coordinator.confirmedFamily = savedFamily;
    return { ok: true, fontFamily: savedFamily };
  }
  let applied: void | boolean | ReaderFontApplyResult;
  try {
    applied = await input.applyToReader(savedFamily);
  } catch {
    // 被新请求抢占导致的失败绝不能误当成原生加载失败而回写旧 confirmedFamily。
    if (!checkCurrent()) {
      return supersededResult();
    }
    return rollbackLoadFailure();
  }
  if (!checkCurrent()) {
    return supersededResult();
  }
  if (applied === 'superseded') {
    return supersededResult();
  }
  if (applied === 'failed' || applied === false) {
    // 已打开阅读器原生加载明确失败：把库回写为已确认值并回滚阅读器。
    return rollbackLoadFailure();
  }
  coordinator.pendingPersistedFamily = null;
  coordinator.confirmedFamily = savedFamily;
  return { ok: true, fontFamily: savedFamily };
}

export function createReaderFontsController({
  driver,
  initialFamily,
  onChange,
  notify,
}: {
  readonly driver: SqliteDriver;
  readonly initialFamily: ReaderFontFamily;
  readonly onChange: (state: ReaderFontsState) => void;
  readonly notify: (message: string) => void;
}) {
  let state = { ...INITIAL_READER_FONTS };
  let active = true;
  let request = 0;
  let durableFamily = initialFamily;
  const coordinator = getDriverFontCoordinator(driver);

  function update(patch: Partial<ReaderFontsState>): void {
    if (!active) return;
    state = { ...state, ...patch };
    onChange(state);
  }

  function isCurrent(token: number): boolean {
    return active && token === request;
  }

  async function acceptWrite(token: number, family: ReaderFontFamily): Promise<void> {
    if (isCurrent(token)) {
      durableFamily = family;
      coordinator.confirmedFamily = family;
      coordinator.pendingPersistedFamily = null;
      update({ selected: family });
    } else if (active && family !== durableFamily) {
      // 请求可能在提交进行中被替换。队列内恢复已确认的档位，再处理下一个写入。
      try {
        await saveReaderPreferences(driver, { fontFamily: durableFamily });
        coordinator.confirmedFamily = durableFamily;
        coordinator.pendingPersistedFamily = null;
      } catch {
        if (active) notify('字体偏好暂时无法保存，稍后再试一次');
      }
    }
  }

  const fontsReady = writeReaderFont(driver, () => getReaderCustomFonts(driver)).then((fonts) => {
    for (const font of fonts) rememberCustomReaderFont(font);
    update({ fonts });
    return true;
  }, () => false);

  async function select(id: ReaderFontFamily, opening = false): Promise<void> {
    if (!active) return;
    const isCustom = id.startsWith('custom:');
    const customId = isCustom ? id.slice('custom:'.length) : null;
    if (customId !== null && state.deleting.includes(customId)) return;

    // 阅读器 Aa 真正接管字体选择：推进 driver 级代次，令设置页旧提交立即过期。
    beginReaderFontSelection(driver);
    const token = ++request;
    update({ pending: id });
    try {
      try {
        if (customId !== null) {
          if (!(await fontsReady)) throw new Error('字体清单暂时无法读取');
          if (!isCurrent(token)) return;
          const font = state.fonts.find((item) => item.id === customId);
          if (font === undefined) throw new Error('找不到字体');
          await loadCustomReaderFont(font);
          await prepareCustomReaderFontGlyphSupport(font);
        } else if (id === 'kai' || id === 'fangsong') {
          await loadBundledFont(id);
        }
      } catch {
        if (!isCurrent(token)) return;
        if (isCustom || opening) {
          await writeReaderFont(driver, async () => {
            if (!isCurrent(token)) return;
            if (opening) {
              if (!(await resetReaderFontFamilyIfSelected(driver, id))) return;
            } else {
              await saveReaderPreferences(driver, { fontFamily: 'system' });
            }
            await acceptWrite(token, 'system');
            if (isCurrent(token)) notify(MISSING_FONT_COPY);
          });
        } else {
          notify('这款字体暂时无法加载，稍后再试一次');
        }
        return;
      }
      if (!isCurrent(token)) return;
      if (opening) {
        update({ selected: id });
        return;
      }
      await writeReaderFont(driver, async () => {
        if (!isCurrent(token)) return;
        const saved = await saveReaderPreferences(driver, { fontFamily: id });
        coordinator.pendingPersistedFamily = saved.fontFamily;
        await acceptWrite(token, saved.fontFamily);
        if (saved.fontFamily !== id && isCurrent(token)) notify(MISSING_FONT_COPY);
      });
    } catch {
      if (isCurrent(token)) notify('字体偏好暂时无法保存，稍后再试一次');
    } finally {
      if (isCurrent(token)) update({ pending: null });
    }
  }

  /**
   * 设置页热同步正文字体：仅加载必要字体并更新内存 `selected` / `durableFamily`。
   * 绝不写 DB、绝不触发自定义字体列表清空、加载失败也绝不重置成 `system`。
   *
   * M05：入口即推进 token 并同步把 `durableFamily` 置为最新外部选择，防止旧
   * `select` 迟到进入 `acceptWrite` 时补写旧值；返回显式三态（M05-R2-01）：
   * - `applied`：加载成功并更新内存态；
   * - `superseded`：被更新请求 / 控制器销毁抢占；
   * - `failed`：原生字体加载明确失败。
   */
  async function applyExternalFamily(family: ReaderFontFamily): Promise<ReaderFontApplyResult> {
    if (!active) return 'superseded';
    const token = ++request;
    const previousDurable = durableFamily;
    durableFamily = family;
    if (family === 'system' || family === 'song') {
      update({ selected: family, pending: null });
      return 'applied';
    }
    update({ pending: family });
    /** 异步加载失败且当前请求仍有效时恢复原 durableFamily（已过期则绝不回改）。 */
    const restoreDurableIfCurrent = (): void => {
      if (isCurrent(token)) {
        durableFamily = previousDurable;
      }
    };
    try {
      if (family === 'kai' || family === 'fangsong') {
        await loadBundledFont(family);
      } else {
        const ready = await fontsReady;
        if (!isCurrent(token)) return 'superseded';
        if (!ready) {
          restoreDurableIfCurrent();
          return 'failed';
        }
        const customId = family.slice('custom:'.length);
        const font = state.fonts.find((item) => item.id === customId);
        if (font === undefined) {
          restoreDurableIfCurrent();
          return 'failed';
        }
        await loadCustomReaderFont(font);
        await prepareCustomReaderFontGlyphSupport(font);
      }
      if (!isCurrent(token)) return 'superseded';
      update({ selected: family });
      return 'applied';
    } catch {
      // 被新请求抢占导致的异常不算原生加载失败，绝不恢复 durableFamily。
      if (!isCurrent(token)) return 'superseded';
      // 原生加载失败时保持当前内存字体，绝不写库或回退 system。
      restoreDurableIfCurrent();
      return 'failed';
    } finally {
      if (isCurrent(token)) update({ pending: null });
    }
  }

  async function importFont(): Promise<void> {
    if (!active || state.importing) return;
    const requestAtStart = request;
    update({ importing: true });
    try {
      await importReaderFont({
        getFonts: () => getReaderCustomFonts(driver),
        commit: (font) => writeReaderFont(driver, async () => {
          await fontsReady;
          if (!active) throw new Error('阅读器已关闭');
          const shouldSelect = isCurrent(requestAtStart);
          if (shouldSelect) {
            // 导入并接管新自定义字体：推进 driver 级代次，令旧设置页提交过期。
            beginReaderFontSelection(driver);
          }
          await addReaderCustomFont(driver, font, { select: shouldSelect });
          await prepareCustomReaderFontGlyphSupport(font);
          if (shouldSelect) {
            let token = requestAtStart;
            if (isCurrent(token)) {
              token = ++request;
              update({ pending: null });
            }
            coordinator.pendingPersistedFamily = customReaderFontId(font.id);
            await acceptWrite(token, customReaderFontId(font.id));
          }
          update({ fonts: [...state.fonts, font] });
        }),
      });
    } catch (error) {
      if (active) notify(error instanceof Error ? error.message : '字体暂时无法导入，稍后再试一次');
    } finally {
      update({ importing: false });
    }
  }

  async function deleteFont(font: ReaderCustomFont): Promise<void> {
    if (!active || state.deleting.includes(font.id)) return;
    const id = customReaderFontId(font.id);
    // 删除字体改写注册表与当前偏好：推进 driver 级代次，令旧设置页提交过期。
    beginReaderFontSelection(driver);
    if (state.pending === id) {
      request += 1;
      update({ pending: null });
    }
    update({ deleting: [...state.deleting, font.id] });
    try {
      await writeReaderFont(driver, async () => {
        await removeReaderCustomFont(driver, font.id);
        const removedCurrent =
          durableFamily === id ||
          coordinator.confirmedFamily === id ||
          coordinator.pendingPersistedFamily === id;
        if (durableFamily === id) durableFamily = 'system';
        if (removedCurrent) {
          coordinator.confirmedFamily = 'system';
          coordinator.pendingPersistedFamily = null;
        }
        update({
          selected: state.selected === id ? 'system' : state.selected,
          fonts: state.fonts.filter((item) => item.id !== font.id),
        });
        customFontRecords.delete(id);
        ideographicSpaceSupport.delete(id);
      });
      try {
        await deleteCustomReaderFontFile(font);
      } catch {
        if (active) notify('字体已移出列表，本地文件暂时无法清理');
      }
    } catch {
      if (active) notify('这款字体暂时无法删除，稍后再试一次');
    } finally {
      update({ deleting: state.deleting.filter((id) => id !== font.id) });
    }
  }

  if (initialFamily !== 'system') void select(initialFamily, true);
  return {
    select,
    applyExternalFamily,
    importFont,
    deleteFont,
    dispose() {
      active = false;
      request += 1;
    },
  };
}
