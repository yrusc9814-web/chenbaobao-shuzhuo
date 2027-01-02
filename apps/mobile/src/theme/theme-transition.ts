/**
 * 全局主题切换编排（VAN-425）。
 *
 * 职责：
 * - 抓取原生窗口快照，提交 React 新主题，再于新主题落到原生视图树后播放墨水扩散揭幕；
 * - 以单飞锁保证连点时绝不叠加第二层揭幕 Overlay，锁带超时兜底自动释放；
 * - 本模块为纯编排，Vitest node 环境安全：只做类型导入，不静态引入原生模块运行时。
 */
import type { GestureResponderEvent } from 'react-native';

import {
  cancelThemeReveal,
  captureThemeRevealSnapshot,
  startThemeReveal,
  type ThemeRevealDirection,
} from '../../modules/glint-theme-reveal/src';

export type { ThemeRevealDirection } from '../../modules/glint-theme-reveal/src';

/** 揭幕圆心（屏幕 dp 坐标）。 */
export interface ThemeTransitionOrigin {
  readonly x: number;
  readonly y: number;
}

/** 主题切换可选项：点击圆心与是否减弱动态。 */
export interface ThemeTransitionOptions {
  readonly origin?: ThemeTransitionOrigin;
  readonly reducedMotion?: boolean;
}

/** 原生双向墨水揭幕默认时长（毫秒）。 */
export const THEME_REVEAL_DURATION_MS = 520;

/** 单飞锁超时兜底时长（毫秒）：超过后自动释放，避免异常路径永久锁死。 */
export const THEME_TRANSITION_LOCK_FALLBACK_MS = 980;

let transitionLocked = false;
let lockFallbackTimer: ReturnType<typeof setTimeout> | null = null;
/** 单调递增令牌：每次加锁 / 强制取消都会递增，旧过渡与旧回调凭此失效。 */
let activeTransitionToken = 0;
/** 当前持有锁的令牌；未持锁时为 0。 */
let currentLockToken = 0;

/** 当前是否处于主题切换单飞锁内。 */
export function isThemeTransitionLocked(): boolean {
  return transitionLocked;
}

/** 尝试获取单飞锁：已锁返回 false；否则置锁并挂超时兜底后返回 true。 */
export function acquireThemeTransitionLock(): boolean {
  if (transitionLocked) {
    return false;
  }
  transitionLocked = true;
  const token = ++activeTransitionToken;
  currentLockToken = token;
  lockFallbackTimer = setTimeout(() => {
    // 仅当定时器仍属于当前这一轮锁时才释放，避免旧定时器误清新一轮锁。
    if (currentLockToken !== token) {
      return;
    }
    transitionLocked = false;
    currentLockToken = 0;
    lockFallbackTimer = null;
  }, THEME_TRANSITION_LOCK_FALLBACK_MS);
  return true;
}

/**
 * 释放单飞锁并清理兜底定时器。
 *
 * 传 `token` 时仅当它仍匹配当前锁才释放，旧过渡的 finally 绝不误伤新一轮锁；
 * 无参调用为强制清理，同时递增令牌使旧过渡失效。
 */
export function releaseThemeTransitionLock(token?: number): void {
  if (token !== undefined) {
    if (token !== currentLockToken) {
      return;
    }
  } else {
    activeTransitionToken += 1;
  }
  if (lockFallbackTimer !== null) {
    clearTimeout(lockFallbackTimer);
    lockFallbackTimer = null;
  }
  currentLockToken = 0;
  transitionLocked = false;
}

/** 从点击事件提取屏幕 dp 坐标；事件为空或坐标非有限数时返回 undefined。 */
export function extractTouchOrigin(
  event: GestureResponderEvent | null | undefined,
): ThemeTransitionOrigin | undefined {
  const nativeEvent = event?.nativeEvent;
  if (!nativeEvent) {
    return undefined;
  }
  const { pageX, pageY } = nativeEvent;
  if (
    typeof pageX !== 'number' ||
    typeof pageY !== 'number' ||
    !Number.isFinite(pageX) ||
    !Number.isFinite(pageY)
  ) {
    return undefined;
  }
  return { x: pageX, y: pageY };
}

/** 等待下一帧绘制；非动画环境退回 16ms 定时器。 */
function waitForNextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
      return;
    }
    setTimeout(resolve, 16);
  });
}

/**
 * 执行一次主题切换编排。
 *
 * 已处于单飞锁内时直接调用 `commit` 落定状态，绝不叠加第二层揭幕；
 * 否则先抓快照，再提交新主题，新主题提交到原生视图树后播放揭幕，最终必定释放锁。
 */
export async function runThemeTransition(params: {
  readonly origin?: ThemeTransitionOrigin;
  readonly commit: () => void;
  readonly durationMs?: number;
  readonly direction?: ThemeRevealDirection;
}): Promise<void> {
  if (!acquireThemeTransitionLock()) {
    params.commit();
    return;
  }
  const token = currentLockToken;
  try {
    let captured = false;
    try {
      captured = await captureThemeRevealSnapshot();
    } catch {
      captured = false;
    }
    if (token !== activeTransitionToken) {
      return;
    }
    params.commit();
    if (!captured) {
      return;
    }
    // 双帧等待：确保 React 新主题已提交并落到原生视图树，再播放揭幕。
    await waitForNextFrame();
    if (token !== activeTransitionToken) {
      return;
    }
    await waitForNextFrame();
    if (token !== activeTransitionToken) {
      return;
    }
    try {
      await startThemeReveal(
        params.origin?.x ?? -1,
        params.origin?.y ?? -1,
        params.durationMs ?? THEME_REVEAL_DURATION_MS,
        params.direction ?? 'expand',
      );
    } catch {
      // 揭幕失败静默降级：状态已落定，不影响交互。
    }
  } finally {
    releaseThemeTransitionLock(token);
  }
}

/** 取消进行中的揭幕并释放单飞锁；任何情况下都不抛异常。 */
export function cancelThemeTransition(): void {
  activeTransitionToken += 1;
  try {
    cancelThemeReveal();
  } catch {
    // 原生取消失败静默忽略，仍需释放单飞锁。
  }
  releaseThemeTransitionLock();
}
