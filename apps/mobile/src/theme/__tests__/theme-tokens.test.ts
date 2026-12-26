/**
 * 主题色板对称性、对比度与外观模式解析纯函数测试。
 */
import { describe, expect, it } from 'vitest';

import { computeContrastRatio } from '@glint/core';

import type { AppThemeMode } from '../../db/app-meta';
import {
  describeAppThemeModeLabel,
  getThemeColors,
  resolveThemeMode,
} from '../theme-mode';
import { colors, darkColors, lightColors } from '../tokens';

describe('ThemeColors 对称性与约束', () => {
  it('lightColors 与 darkColors 顶层键集合与 poster 键集合完全对称', () => {
    const lightKeys = Object.keys(lightColors).sort();
    const darkKeys = Object.keys(darkColors).sort();
    expect(darkKeys).toEqual(lightKeys);

    const lightPosterKeys = Object.keys(lightColors.poster).sort();
    const darkPosterKeys = Object.keys(darkColors.poster).sort();
    expect(darkPosterKeys).toEqual(lightPosterKeys);
    expect(darkColors.poster).toEqual(lightColors.poster);
    expect(colors).toBe(lightColors);
  });

  it('darkColors 绝不包含纯黑 #000000 或死白 #FFFFFF', () => {
    const allValues: string[] = [];
    for (const [key, value] of Object.entries(darkColors)) {
      if (key === 'poster') {
        for (const posterValue of Object.values(darkColors.poster)) {
          allValues.push(posterValue);
        }
      } else if (typeof value === 'string') {
        allValues.push(value);
      }
    }
    for (const val of allValues) {
      const upper = val.toUpperCase();
      expect(upper).not.toBe('#000000');
      expect(upper).not.toBe('#FFFFFF');
    }
  });

  it('深色主题关键前景与背景对比度达标', () => {
    expect(computeContrastRatio(darkColors.key, darkColors.keyText)).toBeGreaterThanOrEqual(7.0);
    expect(computeContrastRatio(darkColors.feltKeyBg, darkColors.feltKeyText)).toBeGreaterThanOrEqual(7.0);
    expect(computeContrastRatio(darkColors.ink, darkColors.sheet)).toBeGreaterThanOrEqual(7.0);
    expect(computeContrastRatio(darkColors.ink2, darkColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(darkColors.ink3, darkColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(darkColors.onBaize, darkColors.baize)).toBeGreaterThanOrEqual(7.0);
    expect(computeContrastRatio(darkColors.onBaize2, darkColors.baize)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(darkColors.onBaize3, darkColors.baize)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(darkColors.link, darkColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(darkColors.warning, darkColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(darkColors.done, darkColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(darkColors.doneText, darkColors.done)).toBeGreaterThanOrEqual(4.5);
  });

  it('浅色主题关键前景与背景对比度达标', () => {
    expect(computeContrastRatio(lightColors.key, lightColors.keyText)).toBeGreaterThanOrEqual(7.0);
    expect(computeContrastRatio(lightColors.feltKeyBg, lightColors.feltKeyText)).toBeGreaterThanOrEqual(7.0);
    expect(computeContrastRatio(lightColors.ink, lightColors.sheet)).toBeGreaterThanOrEqual(7.0);
    expect(computeContrastRatio(lightColors.ink2, lightColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(lightColors.onBaize, lightColors.baize)).toBeGreaterThanOrEqual(7.0);
    expect(computeContrastRatio(lightColors.onBaize2, lightColors.baize)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(lightColors.link, lightColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(lightColors.warning, lightColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(lightColors.done, lightColors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(computeContrastRatio(lightColors.doneText, lightColors.done)).toBeGreaterThanOrEqual(4.5);
  });

  it('海报 11 色在恒定前景（lightColors.onBaize / lightColors.ink）下均达 WCAG AA，且 rust / leaf 选浅字', () => {
    const lightInk = lightColors.onBaize;
    const darkInk = lightColors.ink;
    const palettes = [lightColors.poster, darkColors.poster] as const;
    for (const poster of palettes) {
      const entries = Object.entries(poster) as Array<[keyof typeof poster, string]>;
      expect(entries).toHaveLength(11);
      for (const [hue, bg] of entries) {
        const contrastLight = computeContrastRatio(bg, lightInk);
        const contrastDark = computeContrastRatio(bg, darkInk);
        expect(Math.max(contrastLight, contrastDark), `poster.${hue}`).toBeGreaterThanOrEqual(
          4.5,
        );
        if (hue === 'rust' || hue === 'leaf') {
          expect(contrastLight, `poster.${hue} should prefer onBaize`).toBeGreaterThan(
            contrastDark,
          );
        }
      }
    }
  });
});

describe('theme-mode 纯函数', () => {
  it('resolveThemeMode 覆盖全部组合', () => {
    const systemSchemes: ReadonlyArray<'light' | 'dark' | 'unspecified' | null | undefined> = [
      'light',
      'dark',
      'unspecified',
      null,
      undefined,
    ];
    for (const sys of systemSchemes) {
      expect(resolveThemeMode('light', sys)).toBe('light');
      expect(resolveThemeMode('dark', sys)).toBe('dark');
    }
    expect(resolveThemeMode('system', 'light')).toBe('light');
    expect(resolveThemeMode('system', 'dark')).toBe('dark');
    expect(resolveThemeMode('system', 'unspecified')).toBe('light');
    expect(resolveThemeMode('system', null)).toBe('light');
    expect(resolveThemeMode('system', undefined)).toBe('light');
  });

  it('getThemeColors 与 describeAppThemeModeLabel 返回预期值', () => {
    expect(getThemeColors('light')).toBe(lightColors);
    expect(getThemeColors('dark')).toBe(darkColors);

    const expectedLabels: Readonly<Record<AppThemeMode, string>> = {
      light: '浅色',
      dark: '深色',
      system: '跟随系统',
    };
    for (const [mode, label] of Object.entries(expectedLabels) as Array<[AppThemeMode, string]>) {
      expect(describeAppThemeModeLabel(mode)).toBe(label);
    }
  });
});
