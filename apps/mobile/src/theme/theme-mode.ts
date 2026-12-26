/**
 * 外观模式纯函数解析模块（零 react-native 依赖，供组件与单元测试共用）。
 */
import type { AppThemeMode } from '../db/app-meta';
import { darkColors, lightColors, type ThemeColors } from './tokens';

/** 最终生效的配色方案。 */
export type ResolvedThemeScheme = 'light' | 'dark';

/** 结合用户偏好与系统外观解析出最终生效的配色方案。 */
export function resolveThemeMode(
  mode: AppThemeMode,
  systemScheme: 'light' | 'dark' | 'unspecified' | null | undefined,
): ResolvedThemeScheme {
  if (mode === 'light') {
    return 'light';
  }
  if (mode === 'dark') {
    return 'dark';
  }
  return systemScheme === 'dark' ? 'dark' : 'light';
}

/** 根据最终生效的配色方案返回对应语义色板。 */
export function getThemeColors(scheme: ResolvedThemeScheme): ThemeColors {
  return scheme === 'dark' ? darkColors : lightColors;
}

/** 返回外观模式的中文展示标签。 */
export function describeAppThemeModeLabel(mode: AppThemeMode): string {
  if (mode === 'light') {
    return '浅色';
  }
  if (mode === 'dark') {
    return '深色';
  }
  return '跟随系统';
}
