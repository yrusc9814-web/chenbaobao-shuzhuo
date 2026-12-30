/**
 * T-VAN-387-B2：翻页首次指引标记与今日金句按日固定（纯 app_meta）。
 */
import { describe, expect, it } from 'vitest';

import {
  APP_META_KEYS,
  getReaderPagedGuideSeen,
  markReaderPagedGuideSeen,
  readAppMeta,
  readTodayInspirationPin,
  writeAppMeta,
  writeTodayInspirationPin,
} from '../app-meta';
import { runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

describe('reader_paged_guide_seen', () => {
  it('默认未看过，标记后幂等返回 true', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      expect(await getReaderPagedGuideSeen(driver)).toBe(false);
      await markReaderPagedGuideSeen(driver, 123);
      expect(await getReaderPagedGuideSeen(driver)).toBe(true);
      expect(await readAppMeta(driver, APP_META_KEYS.readerPagedGuideSeen)).toBe('1');
      await markReaderPagedGuideSeen(driver, 456);
      expect(await readAppMeta(driver, APP_META_KEYS.readerPagedGuideSeen)).toBe('1');
    } finally {
      await driver.close();
    }
  });
});

describe('today_inspiration_pin', () => {
  it('缺失 / 坏 JSON / 脏字段安全回落 null，合法写入后可读回', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      expect(await readTodayInspirationPin(driver)).toBeNull();

      await writeAppMeta(driver, APP_META_KEYS.todayInspirationPin, '{坏 JSON', 1);
      expect(await readTodayInspirationPin(driver)).toBeNull();

      await writeAppMeta(
        driver,
        APP_META_KEYS.todayInspirationPin,
        JSON.stringify({ localDate: '', rotationIndex: 0, inspirationId: 'x' }),
        2,
      );
      expect(await readTodayInspirationPin(driver)).toBeNull();

      await writeAppMeta(
        driver,
        APP_META_KEYS.todayInspirationPin,
        JSON.stringify({ localDate: '2026-12-29', rotationIndex: -1, inspirationId: 'x' }),
        3,
      );
      expect(await readTodayInspirationPin(driver)).toBeNull();

      // M06：旧格式缺 bookId / bookId 为空白一律安全回落 null（自动自愈，零迁移）。
      await writeAppMeta(
        driver,
        APP_META_KEYS.todayInspirationPin,
        JSON.stringify({ localDate: '2026-12-29', rotationIndex: 0, inspirationId: 'insp-1' }),
        31,
      );
      expect(await readTodayInspirationPin(driver)).toBeNull();
      await writeAppMeta(
        driver,
        APP_META_KEYS.todayInspirationPin,
        JSON.stringify({
          localDate: '2026-12-29',
          rotationIndex: 0,
          bookId: '   ',
          inspirationId: 'insp-1',
        }),
        32,
      );
      expect(await readTodayInspirationPin(driver)).toBeNull();

      await writeTodayInspirationPin(
        driver,
        {
          localDate: '2026-12-29',
          rotationIndex: 2,
          bookId: 'book-a',
          inspirationId: 'insp-1',
        },
        4,
      );
      expect(await readTodayInspirationPin(driver)).toEqual({
        localDate: '2026-12-29',
        rotationIndex: 2,
        bookId: 'book-a',
        inspirationId: 'insp-1',
      });
      // 写库同样拒绝缺 bookId 的脏数据，不覆盖已有合法固定记录。
      await writeTodayInspirationPin(
        driver,
        {
          localDate: '2026-12-29',
          rotationIndex: 3,
          bookId: '',
          inspirationId: 'insp-2',
        },
        5,
      );
      expect(await readTodayInspirationPin(driver)).toEqual({
        localDate: '2026-12-29',
        rotationIndex: 2,
        bookId: 'book-a',
        inspirationId: 'insp-1',
      });
    } finally {
      await driver.close();
    }
  });
});
