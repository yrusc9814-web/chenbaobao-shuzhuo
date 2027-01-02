import { Platform } from 'react-native';

/** 原生主题揭幕方向：expand 入夜（浅→深）向外漫开；shrink 回昼（深→浅）向按钮收拢。 */
export type ThemeRevealDirection = 'expand' | 'shrink';

/** 原生主题揭幕模块接口（Android：com.glint.themereveal.GlintThemeRevealModule）。 */
export interface GlintThemeRevealNativeModule {
  captureCurrentWindow(): Promise<boolean>;
  startReveal(
    originXDp: number,
    originYDp: number,
    durationMs: number,
    direction?: string,
  ): Promise<boolean>;
  cancelReveal(): void;
}

let cachedNativeModule: GlintThemeRevealNativeModule | null | undefined;

function loadNativeModule(): GlintThemeRevealNativeModule | null {
  if (cachedNativeModule !== undefined) {
    return cachedNativeModule;
  }
  cachedNativeModule = null;
  try {
    if (Platform.OS !== 'android') {
      return cachedNativeModule;
    }
    // 延迟加载 expo-modules-core，避免非原生 / 单测环境触发 react-native 解析失败。
    const core = require('expo-modules-core') as {
      requireOptionalNativeModule?: <T>(moduleName: string) => T | null;
    };
    const requireOptionalNativeModule = core.requireOptionalNativeModule;
    if (typeof requireOptionalNativeModule === 'function') {
      cachedNativeModule =
        requireOptionalNativeModule<GlintThemeRevealNativeModule>('GlintThemeReveal') ?? null;
    }
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

/** 原生主题揭幕模块是否可用（仅 Android 且模块已成功加载时为 true）。 */
export function isNativeThemeRevealAvailable(): boolean {
  return loadNativeModule() !== null;
}

/** 抓取当前窗口快照并挂载全屏揭幕 Overlay；失败或无原生模块时返回 false。 */
export async function captureThemeRevealSnapshot(): Promise<boolean> {
  const native = loadNativeModule();
  if (!native) {
    return false;
  }
  try {
    return await native.captureCurrentWindow();
  } catch {
    return false;
  }
}

/** 以点击坐标（dp）为圆心播放双向揭幕动画；失败或无原生模块时返回 false。 */
export async function startThemeReveal(
  originX: number,
  originY: number,
  durationMs: number = 520,
  direction: ThemeRevealDirection = 'expand',
): Promise<boolean> {
  const native = loadNativeModule();
  if (!native) {
    return false;
  }
  try {
    return await native.startReveal(originX, originY, durationMs, direction);
  } catch {
    return false;
  }
}

/** 取消并卸载当前揭幕 Overlay（无原生模块时为 no-op）。 */
export function cancelThemeReveal(): void {
  const native = loadNativeModule();
  if (!native) {
    return;
  }
  try {
    native.cancelReveal();
  } catch {
    // 原生侧已卸载时静默忽略。
  }
}
