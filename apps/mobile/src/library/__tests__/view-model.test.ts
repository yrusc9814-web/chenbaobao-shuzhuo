/**
 * 书房视图模型进度格式化回归（B-02）。
 */
import { describe, expect, it } from 'vitest';

import type { LibraryBookSummary } from '../../db/library-store';
import {
  filterLibraryBooks,
  formatReadingProgressPercent,
  resolveConciseBookIntro,
  selectRecentShelfBooks,
  toBookDetailItem,
  toShelfMorphBook,
  toVinylShelfBook,
} from '../view-model';

function makeBook(overrides: Partial<LibraryBookSummary> = {}): LibraryBookSummary {
  return {
    id: 'book-progress',
    title: '测试书',
    author: '测试作者',
    subtitle: null,
    summary: null,
    sourceType: 'epub',
    kind: 'literary',
    packId: null,
    packVersion: null,
    chapterCount: 1,
    readChapterCount: 0,
    paragraphCount: 1556,
    questionCount: 0,
    masteredQuestionCount: 0,
    highlightCount: 0,
    progress: 0,
    excerpt: '节选正文',
    hue: 'cobalt',
    motif: 'stacked_bars',
    importedAtMs: 1_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

describe('formatReadingProgressPercent 与 captionFor（B-02）', () => {
  it('1555 / 1556 截断为 99%，不误显示为 100% 或已读完', () => {
    const progress = 1555 / 1556;
    expect(formatReadingProgressPercent(progress)).toBe(99);

    const book = makeBook({ progress });
    expect(toBookDetailItem(book).caption).toBe('读了 99%');
    expect(toShelfMorphBook(book).caption).toBe('读了 99%');
  });

  it('仅 progress >= 1 时返回 100 并显示已读完', () => {
    expect(formatReadingProgressPercent(1)).toBe(100);
    expect(formatReadingProgressPercent(1.2)).toBe(100);
    const book = makeBook({ progress: 1, readChapterCount: 1 });
    expect(toBookDetailItem(book).caption).toBe('已读完');
    expect(toShelfMorphBook(book).caption).toBe('已读完');
  });

  it('0 与非法值安全返回 0 并保持未开读文案', () => {
    expect(formatReadingProgressPercent(0)).toBe(0);
    expect(formatReadingProgressPercent(-0.1)).toBe(0);
    expect(formatReadingProgressPercent(Number.NaN)).toBe(0);
    const book = makeBook({ progress: 0 });
    expect(toBookDetailItem(book).caption).toBe('共 1 章 · 尚未开读');
    expect(toShelfMorphBook(book).compactCaption).toBe('导入 · 未读');
  });

  it('内置书海报架短文案：两字分类简称打头（未读 / 阅读中 / 已读），完整 caption 不变', () => {
    const unread = makeBook({
      packId: 'book-10-guan-jian-dui-hua',
      chapterCount: 3,
      progress: 0,
    });
    expect(toShelfMorphBook(unread).compactCaption).toBe('沟通 · 未读');
    expect(toShelfMorphBook(unread).caption).toBe('共 3 章 · 尚未开读');
    expect(toShelfMorphBook(unread).categoryLabel).toBe('沟通谈判');

    const reading = makeBook({
      packId: 'book-10-guan-jian-dui-hua',
      chapterCount: 3,
      progress: 1555 / 1556,
    });
    expect(toShelfMorphBook(reading).compactCaption).toBe('沟通 · 99%');

    const finished = makeBook({
      packId: 'book-10-guan-jian-dui-hua',
      chapterCount: 3,
      progress: 1,
      readChapterCount: 3,
    });
    expect(toShelfMorphBook(finished).compactCaption).toBe('沟通 · 已读');
  });
});

describe('resolveConciseBookIntro 精炼简介', () => {
  it('优先使用一句话定位 subtitle', () => {
    const intro = resolveConciseBookIntro({
      subtitle: '  一句定位  ',
      summary: '更长的摘要第一句。第二句。',
      chapterCount: 3,
      paragraphCount: 10,
      questionCount: 0,
    });
    expect(intro).toBe('一句定位');
  });

  it('无 subtitle 时取 summary 首句，超 48 码点截断为 47 字 + 省略号', () => {
    expect(
      resolveConciseBookIntro({
        summary: '第一句摘要。第二句不该出现。',
        chapterCount: 3,
        paragraphCount: 10,
        questionCount: 0,
      }),
    ).toBe('第一句摘要');

    const exact48 = '甲'.repeat(48);
    expect(
      resolveConciseBookIntro({
        summary: exact48,
        chapterCount: 3,
        paragraphCount: 10,
        questionCount: 0,
      }),
    ).toBe(exact48);

    expect(
      resolveConciseBookIntro({
        summary: '甲'.repeat(60),
        chapterCount: 3,
        paragraphCount: 10,
        questionCount: 0,
      }),
    ).toBe(`${'甲'.repeat(47)}…`);
  });

  it('无 subtitle 与 summary 时回落统计文案', () => {
    expect(
      resolveConciseBookIntro({
        chapterCount: 0,
        paragraphCount: 0,
        questionCount: 12,
      }),
    ).toBe('纯题包 · 12 道练习题');
    expect(
      resolveConciseBookIntro({
        subtitle: '   ',
        summary: '   ',
        chapterCount: 0,
        paragraphCount: 0,
        questionCount: 0,
      }),
    ).toBe('本地藏书 · 暂无正文');
    expect(
      resolveConciseBookIntro({
        chapterCount: 4,
        paragraphCount: 120,
        questionCount: 30,
      }),
    ).toBe('4 章 · 120 段 · 30 道题');
  });

  it('toBookDetailItem：fullSummary 仅在长于 / 不同于 intro 时输出，caption 保持原样', () => {
    const withFull = makeBook({
      packId: 'book-10-guan-jian-dui-hua',
      subtitle: '一句定位',
      summary: '完整摘要第一句。第二句展开。',
      chapterCount: 3,
    });
    const detail = toBookDetailItem(withFull);
    expect(detail.intro).toBe('一句定位');
    expect(detail.fullSummary).toBe('完整摘要第一句。第二句展开。');
    expect(detail.categoryLabel).toBe('沟通谈判');
    expect(detail.caption).toBe('共 3 章 · 尚未开读');

    const sameAsIntro = makeBook({
      subtitle: '一句定位',
      summary: '  一句定位  ',
      chapterCount: 3,
    });
    expect(toBookDetailItem(sameAsIntro).fullSummary).toBeUndefined();

    const noSummary = makeBook({ subtitle: null, summary: null, chapterCount: 3 });
    expect(toBookDetailItem(noSummary).fullSummary).toBeUndefined();
  });

  it('toVinylShelfBook：透传精炼简介与分类标签', () => {
    const vinyl = toVinylShelfBook(
      makeBook({ packId: 'book-02-ying-xiang-li', subtitle: '一句定位', chapterCount: 12 }),
    );
    expect(vinyl.intro).toBe('一句定位');
    expect(vinyl.categoryLabel).toBe('说服影响');
  });
});

describe('selectRecentShelfBooks 顶部书架去重与推荐先读', () => {
  it('有正文且正在读的书存在时，保持原顺序返回「最近在读」全部在读书', () => {
    const readingA = makeBook({ id: 'a', chapterCount: 3, progress: 0.25 });
    const finished = makeBook({ id: 'f', chapterCount: 4, progress: 1 });
    const unread = makeBook({ id: 'u', chapterCount: 2, progress: 0 });
    const readingB = makeBook({ id: 'b', chapterCount: 5, progress: 0.6 });
    const practiceOnly = makeBook({ id: 'p', chapterCount: 0, progress: 0.5 });

    const shelf = selectRecentShelfBooks([readingA, finished, unread, readingB, practiceOnly]);
    expect(shelf.mode).toBe('reading');
    expect(shelf.title).toBe('最近在读');
    expect(shelf.books.map((book) => book.id)).toEqual(['a', 'b']);
  });

  it('没有在读书时推荐先读：有正文优先，最多 5 本且《关键对话》置顶第 0 位', () => {
    const primary = makeBook({
      id: 'primary',
      packId: 'book-10-guan-jian-dui-hua',
      chapterCount: 2,
      progress: 0,
    });
    const others = Array.from({ length: 7 }, (_, index) =>
      makeBook({ id: `readable-${index}`, chapterCount: 2, progress: index === 2 ? 1 : 0 }),
    );
    const practiceOnly = makeBook({ id: 'practice', chapterCount: 0, progress: 0 });

    // 无在读书，primary 即使排在池子后部也必须置顶第 0 位，其余保持原顺序最多 4 本。
    const shelf = selectRecentShelfBooks([...others, primary, practiceOnly]);
    expect(shelf.mode).toBe('recommended');
    expect(shelf.title).toBe('推荐先读');
    expect(shelf.books).toHaveLength(5);
    expect(shelf.books[0]?.id).toBe('primary');
    expect(shelf.books.map((book) => book.id)).toEqual([
      'primary',
      'readable-0',
      'readable-1',
      'readable-2',
      'readable-3',
    ]);
  });

  it('全无正文时兜底全部藏书，最多 5 本且不包含纯题包以外遗漏', () => {
    const books = Array.from({ length: 6 }, (_, index) =>
      makeBook({ id: `practice-${index}`, chapterCount: 0, progress: 0 }),
    );
    const shelf = selectRecentShelfBooks(books);
    expect(shelf.mode).toBe('recommended');
    expect(shelf.title).toBe('推荐先读');
    expect(shelf.books.map((book) => book.id)).toEqual([
      'practice-0',
      'practice-1',
      'practice-2',
      'practice-3',
      'practice-4',
    ]);
  });
});

describe('filterLibraryBooks 实时搜索', () => {
  const books = [
    makeBook({ id: '1', title: '关键对话', author: '科里·帕特森' }),
    makeBook({ id: '2', title: '非暴力沟通', author: '马歇尔·卢森堡' }),
    makeBook({ id: '3', title: 'Power Reading', author: 'Alice Zhang' }),
  ];

  it('去首尾空白且大小写不敏感匹配书名或作者', () => {
    expect(filterLibraryBooks(books, '  关键  ').map((book) => book.id)).toEqual(['1']);
    expect(filterLibraryBooks(books, '卢森堡').map((book) => book.id)).toEqual(['2']);
    expect(filterLibraryBooks(books, 'POWER').map((book) => book.id)).toEqual(['3']);
    expect(filterLibraryBooks(books, 'alice').map((book) => book.id)).toEqual(['3']);
  });

  it('空白查询原样返回输入引用，无匹配返回空数组', () => {
    expect(filterLibraryBooks(books, '')).toBe(books);
    expect(filterLibraryBooks(books, '   ')).toBe(books);
    expect(filterLibraryBooks(books, '不存在的作者')).toEqual([]);
  });
});

describe('toShelfMorphBook 透传作者', () => {
  it('输出 author 供详单模式拼接进度与作者', () => {
    const book = makeBook({ author: '测试作者' });
    expect(toShelfMorphBook(book).author).toBe('测试作者');
  });
});
