/**
 * 书房视图模型进度格式化回归（B-02）。
 */
import { describe, expect, it } from 'vitest';

import type { LibraryBookSummary } from '../../db/library-store';
import {
  formatReadingProgressPercent,
  toBookDetailItem,
  toShelfMorphBook,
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
    expect(toShelfMorphBook(book).compactCaption).toBe('1 章 · 未读');
  });
});
