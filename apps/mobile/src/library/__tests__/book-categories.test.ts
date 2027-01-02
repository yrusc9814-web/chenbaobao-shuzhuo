/**
 * 书房中文分类真源（VAN-439 / M6-FINAL-2）。
 *
 * 覆盖：30 本真书全量映射、各类册数、两字短标签、个人导入兜底、动态筛选项与过滤引用契约。
 */
import { describe, expect, it } from 'vitest';

import { DEMO_BOOK_PACK_IDS } from '../../db/demo-packs';
import {
  BOOK_CATEGORIES,
  CLOUD_BOOK_PACK_IDS,
  buildAvailableCategoryFilters,
  filterBooksByCategory,
  resolveBookCategory,
} from '../book-categories';

describe('书房中文分类真源', () => {
  it('30 本真书（21 内置 + 9 云端）逐一命中非 custom 分类且各类册数精确', () => {
    expect(DEMO_BOOK_PACK_IDS).toHaveLength(21);
    expect(CLOUD_BOOK_PACK_IDS).toHaveLength(9);
    const allPackIds: readonly string[] = [...DEMO_BOOK_PACK_IDS, ...CLOUD_BOOK_PACK_IDS];
    expect(new Set(allPackIds).size).toBe(30);

    const counts = new Map<string, number>();
    for (const packId of allPackIds) {
      const category = resolveBookCategory(packId);
      expect(category.key).not.toBe('custom');
      counts.set(category.key, (counts.get(category.key) ?? 0) + 1);
    }

    expect(counts.get('communication')).toBe(10);
    expect(counts.get('psychology')).toBe(4);
    expect(counts.get('influence')).toBe(3);
    expect(counts.get('thinking')).toBe(3);
    expect(counts.get('society')).toBe(4);
    expect(counts.get('philosophy')).toBe(6);
    expect(counts.get('custom')).toBeUndefined();
  });

  it('每个分类的 shortLabel 严格为两字', () => {
    expect(BOOK_CATEGORIES).toHaveLength(7);
    for (const category of BOOK_CATEGORIES) {
      expect(Array.from(category.shortLabel)).toHaveLength(2);
    }
  });

  it('空值与未知 packId 一律归入「个人导入」', () => {
    for (const packId of [null, undefined, '', '   ', 'unknown-local-epub']) {
      const category = resolveBookCategory(packId);
      expect(category.key).toBe('custom');
      expect(category.label).toBe('个人导入');
      expect(category.shortLabel).toBe('导入');
    }
  });

  it('buildAvailableCategoryFilters 动态隐藏 0 册分类，空书库返回空数组', () => {
    expect(buildAvailableCategoryFilters([])).toEqual([]);

    const options = buildAvailableCategoryFilters([
      { packId: 'book-10-guan-jian-dui-hua' },
      { packId: 'book-02-ying-xiang-li' },
      { packId: null },
    ]);
    expect(options.map((option) => option.key)).toEqual([
      'all',
      'communication',
      'influence',
      'custom',
    ]);
    expect(options[0]).toEqual({ key: 'all', label: '全部', shortLabel: '全部', count: 3 });
    expect(options[1]).toEqual({
      key: 'communication',
      label: '沟通谈判',
      shortLabel: '沟通',
      count: 1,
    });
  });

  it('filterBooksByCategory：all 原样返回输入引用，其它按分类过滤', () => {
    const books = [
      { id: 'a', packId: 'book-10-guan-jian-dui-hua' },
      { id: 'b', packId: 'book-02-ying-xiang-li' },
      { id: 'c', packId: null },
    ];
    expect(filterBooksByCategory(books, 'all')).toBe(books);
    expect(filterBooksByCategory(books, 'communication').map((book) => book.id)).toEqual(['a']);
    expect(filterBooksByCategory(books, 'influence').map((book) => book.id)).toEqual(['b']);
    expect(filterBooksByCategory(books, 'custom').map((book) => book.id)).toEqual(['c']);
    expect(filterBooksByCategory(books, 'philosophy')).toEqual([]);
  });
});
