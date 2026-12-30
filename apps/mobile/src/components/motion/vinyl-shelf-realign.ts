/**
 * 书架重新对齐判断（T-VAN-387-B1 P0-4）。
 *
 * 零依赖纯函数：判断 books 数组变化后是否需要回弹对齐。
 * 典型场景：后台分批在尾部追加书目时，焦点书位置未变，
 * 此时不应无条件回弹，避免打断用户正在进行的横滑。
 */

/** 对齐判断输入：焦点书查找结果与目标、当前窗口中心下标。 */
export interface VinylShelfRealignInput {
  /** 焦点书在新数组中的下标；未找到为 -1。 */
  readonly foundIndex: number;
  /** 夹取后的目标下标。 */
  readonly clamped: number;
  /** 当前窗口中心下标。 */
  readonly windowCenterIndex: number;
}

/**
 * 是否需要重新对齐：
 * - 焦点书仍在且位置未变（foundIndex >= 0 且 clamped === windowCenterIndex）
 *   返回 false，跳过回弹；
 * - 焦点书被删除（foundIndex < 0）或位置真变（clamped !== windowCenterIndex）
 *   返回 true，保持原有回弹对齐。
 */
export function shouldRealignVinylShelf(input: VinylShelfRealignInput): boolean {
  if (input.foundIndex >= 0 && input.clamped === input.windowCenterIndex) {
    return false;
  }
  return true;
}

/**
 * 手势 finalize 时是否需要补一次安全钳制对齐（N01 / FIX2）：
 * - 手势未真正激活横滑（未越过 activeOffsetX）→ 不对齐；
 * - 手势被取消（`!didEnd`，未走 `onEnd`）→ 需要把悬浮中的 `scrollIndex` 钳制对齐；
 * - `onEnd` 已算出速度投射目标 `endTarget` 并启动弹簧 / timing 动画时，仅当
 *   `endTarget` 越界（如 `books` 刚缩容）才补对齐；仍在 `[0, maxIndex]` 合法范围内
 *   一律不覆写惯性滑行。
 */
export function shouldRealignAfterPanFinalize(input: {
  readonly wasDragging: boolean;
  readonly didEnd: boolean;
  readonly endTarget: number;
  readonly maxIndex: number;
}): boolean {
  if (!input.wasDragging) {
    return false;
  }
  if (!input.didEnd) {
    return true;
  }
  return input.endTarget < 0 || input.endTarget > input.maxIndex;
}
