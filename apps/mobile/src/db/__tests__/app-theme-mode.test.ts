/**
 * 应用外观模式（light / dark / system）持久化测试。
 */
import { describe, expect, it } from 'vitest';

import {
  APP_META_KEYS,
  APP_THEME_MODES,
  DEFAULT_APP_THEME_MODE,
  getAppThemeMode,
  isAppThemeMode,
  readAppMeta,
  setAppThemeMode,
  type AppThemeMode,
} from '../app-meta';
import { runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

describe('appThemeMode 持久化', () => {
  it('默认档位为 light，且校验器只接受三档合法值', async () => {
    expect(DEFAULT_APP_THEME_MODE).toBe('light');
    expect(APP_THEME_MODES).toEqual(['light', 'dark', 'system']);
    for (const mode of APP_THEME_MODES) {
      expect(isAppThemeMode(mode)).toBe(true);
    }
    expect(isAppThemeMode('')).toBe(false);
    expect(isAppThemeMode('DARK')).toBe(false);
    expect(isAppThemeMode('auto')).toBe(false);
    expect(isAppThemeMode(null)).toBe(false);
    expect(isAppThemeMode(undefined)).toBe(false);
    expect(isAppThemeMode(123)).toBe(false);

    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      expect(await getAppThemeMode(driver)).toBe('light');
    } finally {
      await driver.close();
    }
  });

  it('setAppThemeMode 可读写 light / dark / system 并持久化至 app_meta', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      for (const mode of APP_THEME_MODES) {
        const saved = await setAppThemeMode(driver, mode, 1234);
        expect(saved).toBe(mode);
        expect(await readAppMeta(driver, APP_META_KEYS.appThemeMode)).toBe(mode);
        expect(await getAppThemeMode(driver)).toBe(mode);
      }
    } finally {
      await driver.close();
    }
  });

  it('数据库手工写入非法脏值时读取安全回退到 light', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await driver.run(
        'INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)',
        [APP_META_KEYS.appThemeMode, 'midnight-neon'],
      );
      expect(await getAppThemeMode(driver)).toBe('light');
    } finally {
      await driver.close();
    }
  });

  it('运行时传入非法值写入时安全回退到 light 并落库返回', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await setAppThemeMode(driver, 'dark', 100);
      expect(await getAppThemeMode(driver)).toBe('dark');

      const result = await setAppThemeMode(
        driver,
        'sepia' as unknown as AppThemeMode,
        200,
      );
      expect(result).toBe('light');
      expect(await readAppMeta(driver, APP_META_KEYS.appThemeMode)).toBe('light');
      expect(await getAppThemeMode(driver)).toBe('light');
    } finally {
      await driver.close();
    }
  });
});
