/**
 * T-VAN-387-B2 P1-6：已收起内置书清单带书名 / 作者，支持按本恢复与空数组护栏。
 */
import { describe, expect, it } from 'vitest';

import { APP_META_KEYS, writeAppMeta } from '../app-meta';
import { listDismissedBuiltinDemoPacks, restoreBuiltinDemoPacks } from '../bootstrap';
import { runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const BOOK_13 = 'book-13-zhang-kong-tan-hua';
const BOOK_14 = 'book-14-fei-bao-li-gou-tong';

describe('已收起内置书按本勾选找回（真实 SQLite）', () => {
  it('清单补齐书名与作者；空数组不恢复；显式单本只恢复指定书', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await writeAppMeta(
        driver,
        APP_META_KEYS.dismissedDemoPackIds,
        JSON.stringify([BOOK_13, BOOK_14]),
        1000,
      );

      const list = await listDismissedBuiltinDemoPacks(driver);
      expect(list.map((item) => item.packId)).toEqual([BOOK_13, BOOK_14]);
      const byId = new Map(list.map((item) => [item.packId, item]));
      expect(byId.get(BOOK_13)).toMatchObject({
        title: '掌控谈话',
        author: '克里斯·沃斯、塔尔·拉兹 著；赵坤 译',
      });
      expect(byId.get(BOOK_14)).toMatchObject({
        title: '非暴力沟通',
        author: '[美] 马歇尔·卢森堡 著；阮胤华 译',
      });

      // 显式空数组：不恢复任何一本，全部保留。
      expect(await restoreBuiltinDemoPacks(driver, [])).toEqual({
        restoredCount: 0,
        restoredPackIds: [],
      });
      expect((await listDismissedBuiltinDemoPacks(driver)).map((item) => item.packId)).toEqual([
        BOOK_13,
        BOOK_14,
      ]);

      // 只勾选一本：仅恢复 book-13，book-14 继续保持已收起。
      const restored = await restoreBuiltinDemoPacks(driver, [BOOK_13]);
      expect(restored).toEqual({
        restoredCount: 1,
        restoredPackIds: [BOOK_13],
      });
      expect((await listDismissedBuiltinDemoPacks(driver)).map((item) => item.packId)).toEqual([
        BOOK_14,
      ]);
    } finally {
      await driver.close();
    }
  }, 30_000);
});
