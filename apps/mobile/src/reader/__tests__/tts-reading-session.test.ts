/**
 * VAN-430：朗读会话纯函数单测。
 */
import { describe, expect, it } from 'vitest';

import type { TtsPlaybackSnapshot } from '../../../modules/glint-tts/src';
import {
  buildTtsChapterParagraphs,
  chunkListeningSeconds,
  isTargetInPagedRange,
  isTtsScrollFollowPaused,
  pauseTtsScrollFollow,
  resolveNextChapterSlotForTts,
  resolveTtsScrollTargetSlot,
  resolveTtsSleepTimerMinutes,
  resolveTtsStartPosition,
  resumeTtsScrollFollow,
  shouldRestoreFromTtsSnapshot,
  splitParagraphForTtsHighlight,
  TTS_SCROLL_FOLLOW_PAUSE_MS,
} from '../tts-reading-session';

function makeSnapshot(overrides: Partial<TtsPlaybackSnapshot> = {}): TtsPlaybackSnapshot {
  return {
    state: 'playing',
    bookId: 'book-1',
    chapterIndex: 1,
    chapterSlot: 0,
    paragraphIndex: 0,
    sentenceIndex: 0,
    sentenceUtf16Start: 0,
    sentenceUtf16End: 4,
    positionMs: 0,
    voiceId: 'suqing',
    speed: 1.0,
    sleepTimerMode: 'off',
    sleepTimerMinutes: 0,
    ...overrides,
  };
}

describe('buildTtsChapterParagraphs', () => {
  it('过滤重复章名与空段，严格保留原始 paragraphIndex', () => {
    const paragraphs = ['第一章 起风', '第一段正文', '   ', '', '第二段正文'];
    const result = buildTtsChapterParagraphs('第一章 起风', paragraphs);
    expect(result).toEqual([
      { paragraphIndex: 1, text: '第一段正文' },
      { paragraphIndex: 4, text: '第二段正文' },
    ]);
  });

  it('查阅目标段为 0 时不隐藏首段（与 classifyChapterParagraphs 口径一致）', () => {
    const paragraphs = ['第一章 起风', '第一段正文'];
    const result = buildTtsChapterParagraphs('第一章 起风', paragraphs, {
      evidenceParagraphIndex: 0,
    });
    expect(result.map((item) => item.paragraphIndex)).toEqual([0, 1]);
  });

  it('空章节返回空数组', () => {
    expect(buildTtsChapterParagraphs('空章', [])).toEqual([]);
  });
});

describe('resolveTtsStartPosition', () => {
  const paragraphs = [
    { paragraphIndex: 1, text: 'abcdef' },
    { paragraphIndex: 3, text: 'gh' },
  ];

  it('空队列返回 null', () => {
    expect(
      resolveTtsStartPosition({ paragraphs: [], currentParagraphIndex: 0 }),
    ).toBeNull();
  });

  it('命中当前段：偏移钳制在 [0, text.length - 1]', () => {
    expect(
      resolveTtsStartPosition({
        paragraphs,
        currentParagraphIndex: 1,
        currentLocalCharOffset: 2,
      }),
    ).toEqual({ startParagraphIndex: 1, startUtf16Offset: 2 });
    expect(
      resolveTtsStartPosition({
        paragraphs,
        currentParagraphIndex: 1,
        currentLocalCharOffset: 99,
      }),
    ).toEqual({ startParagraphIndex: 1, startUtf16Offset: 5 });
    expect(
      resolveTtsStartPosition({
        paragraphs,
        currentParagraphIndex: 1,
        currentLocalCharOffset: -4,
      }),
    ).toEqual({ startParagraphIndex: 1, startUtf16Offset: 0 });
    expect(
      resolveTtsStartPosition({
        paragraphs,
        currentParagraphIndex: 1,
        currentLocalCharOffset: Number.NaN,
      }),
    ).toEqual({ startParagraphIndex: 1, startUtf16Offset: 0 });
  });

  it('当前段被过滤：回落到首个更大的段首；再不行回落队列首段', () => {
    expect(
      resolveTtsStartPosition({
        paragraphs,
        currentParagraphIndex: 0,
        currentLocalCharOffset: 3,
      }),
    ).toEqual({ startParagraphIndex: 1, startUtf16Offset: 0 });
    expect(
      resolveTtsStartPosition({
        paragraphs,
        currentParagraphIndex: 2,
        currentLocalCharOffset: 1,
      }),
    ).toEqual({ startParagraphIndex: 3, startUtf16Offset: 0 });
    expect(
      resolveTtsStartPosition({
        paragraphs,
        currentParagraphIndex: 9,
        currentLocalCharOffset: 1,
      }),
    ).toEqual({ startParagraphIndex: 1, startUtf16Offset: 0 });
  });
});

describe('chunkListeningSeconds', () => {
  it('默认按 60 秒分片', () => {
    expect(chunkListeningSeconds(135)).toEqual([60, 60, 15]);
    expect(chunkListeningSeconds(60)).toEqual([60]);
    expect(chunkListeningSeconds(59.9)).toEqual([59]);
  });

  it('自定义分片与 600 秒上限', () => {
    expect(chunkListeningSeconds(100, 30)).toEqual([30, 30, 30, 10]);
    expect(chunkListeningSeconds(1200, 1000)).toEqual([600, 600]);
    expect(chunkListeningSeconds(10, 0)).toEqual([10]);
  });

  it('非正数 / 非有限数 / 取整为 0 返回空数组', () => {
    expect(chunkListeningSeconds(0)).toEqual([]);
    expect(chunkListeningSeconds(-5)).toEqual([]);
    expect(chunkListeningSeconds(Number.NaN)).toEqual([]);
    expect(chunkListeningSeconds(Number.POSITIVE_INFINITY)).toEqual([]);
    expect(chunkListeningSeconds(0.5)).toEqual([]);
  });
});

describe('resolveTtsSleepTimerMinutes', () => {
  it('分钟档位返回对应分钟数，其余返回 0', () => {
    expect(resolveTtsSleepTimerMinutes('15m')).toBe(15);
    expect(resolveTtsSleepTimerMinutes('30m')).toBe(30);
    expect(resolveTtsSleepTimerMinutes('45m')).toBe(45);
    expect(resolveTtsSleepTimerMinutes('60m')).toBe(60);
    expect(resolveTtsSleepTimerMinutes('off')).toBe(0);
    expect(resolveTtsSleepTimerMinutes('end_of_chapter')).toBe(0);
  });
});

describe('resolveNextChapterSlotForTts', () => {
  it('正常返回下一章', () => {
    expect(resolveNextChapterSlotForTts(0, 3, false)).toBe(1);
    expect(resolveNextChapterSlotForTts(1, 3, false)).toBe(2);
  });

  it('末章返回 null', () => {
    expect(resolveNextChapterSlotForTts(2, 3, false)).toBeNull();
  });

  it('定时关闭「播完本章」始终返回 null', () => {
    expect(resolveNextChapterSlotForTts(0, 3, true)).toBeNull();
  });

  it('非法参数安全返回 null', () => {
    expect(resolveNextChapterSlotForTts(0, 0, false)).toBeNull();
    expect(resolveNextChapterSlotForTts(-1, 3, false)).toBeNull();
    expect(resolveNextChapterSlotForTts(Number.NaN, 3, false)).toBeNull();
  });
});

describe('shouldRestoreFromTtsSnapshot', () => {
  const chapters = [
    { chapterIndex: 0, paragraphCount: 5 },
    { chapterIndex: 2, paragraphCount: 3 },
  ];

  it('同书活跃态命中：按真实章号匹配槽位并钳制段号', () => {
    expect(
      shouldRestoreFromTtsSnapshot({
        snapshot: makeSnapshot({
          state: 'playing',
          chapterIndex: 2,
          chapterSlot: 99,
          paragraphIndex: 2,
          localCharOffset: 7,
        }),
        bookId: 'book-1',
        chapters,
      }),
    ).toEqual({
      chapterSlot: 1,
      paragraphIndex: 2,
      localCharOffset: 7,
      isActiveSession: true,
    });
  });

  it('paused / loading 属于活跃会话，stopped 不是', () => {
    for (const state of ['paused', 'loading'] as const) {
      const restored = shouldRestoreFromTtsSnapshot({
        snapshot: makeSnapshot({ state, chapterIndex: 0 }),
        bookId: 'book-1',
        chapters,
      });
      expect(restored?.isActiveSession).toBe(true);
    }
    const stopped = shouldRestoreFromTtsSnapshot({
      snapshot: makeSnapshot({ state: 'stopped', chapterIndex: 0 }),
      bookId: 'book-1',
      chapters,
    });
    expect(stopped?.isActiveSession).toBe(false);
  });

  it('跨书隔离返回 null', () => {
    expect(
      shouldRestoreFromTtsSnapshot({
        snapshot: makeSnapshot({ bookId: 'book-2' }),
        bookId: 'book-1',
        chapters,
      }),
    ).toBeNull();
    expect(
      shouldRestoreFromTtsSnapshot({
        snapshot: null,
        bookId: 'book-1',
        chapters,
      }),
    ).toBeNull();
  });

  it('缺章：chapterIndex 找不到时回退校验 chapterSlot；都不行返回 null', () => {
    const bySlot = shouldRestoreFromTtsSnapshot({
      snapshot: makeSnapshot({ chapterIndex: 99, chapterSlot: 1 }),
      bookId: 'book-1',
      chapters,
    });
    expect(bySlot?.chapterSlot).toBe(1);
    expect(
      shouldRestoreFromTtsSnapshot({
        snapshot: makeSnapshot({ chapterIndex: 99, chapterSlot: null }),
        bookId: 'book-1',
        chapters,
      }),
    ).toBeNull();
    expect(
      shouldRestoreFromTtsSnapshot({
        snapshot: makeSnapshot({ chapterIndex: 0 }),
        bookId: 'book-1',
        chapters: [],
      }),
    ).toBeNull();
  });

  it('段号 / 偏移非法时钳制到合法范围', () => {
    const restored = shouldRestoreFromTtsSnapshot({
      snapshot: makeSnapshot({
        chapterIndex: 2,
        paragraphIndex: 99,
        localCharOffset: -8,
      }),
      bookId: 'book-1',
      chapters,
    });
    expect(restored).toEqual({
      chapterSlot: 1,
      paragraphIndex: 2,
      localCharOffset: 0,
      isActiveSession: true,
    });
  });
});

describe('滚动模式防劫持跟随状态机', () => {
  it('暂停窗口默认 6000ms，到期自动恢复', () => {
    expect(TTS_SCROLL_FOLLOW_PAUSE_MS).toBe(6000);
    const state = pauseTtsScrollFollow(1000);
    expect(state).toEqual({ pausedUntilMs: 7000 });
    expect(isTtsScrollFollowPaused(state, 6500)).toBe(true);
    expect(isTtsScrollFollowPaused(state, 7000)).toBe(false);
    expect(isTtsScrollFollowPaused(state, 7001)).toBe(false);
  });

  it('支持自定义时长与显式恢复', () => {
    expect(pauseTtsScrollFollow(1000, 250)).toEqual({ pausedUntilMs: 1250 });
    const resumed = resumeTtsScrollFollow();
    expect(resumed).toEqual({ pausedUntilMs: 0 });
    expect(isTtsScrollFollowPaused(resumed, 1)).toBe(false);
  });

  it('非法时长安全回落默认值', () => {
    expect(pauseTtsScrollFollow(0, Number.NaN)).toEqual({ pausedUntilMs: 6000 });
    expect(pauseTtsScrollFollow(0, -100)).toEqual({ pausedUntilMs: 6000 });
  });
});

describe('resolveTtsScrollTargetSlot', () => {
  const items = [{ index: 1 }, { index: 3 }, { index: 5 }];

  it('返回目标段对应槽位', () => {
    expect(resolveTtsScrollTargetSlot(items, 3)).toBe(1);
    expect(resolveTtsScrollTargetSlot(items, 0)).toBe(0);
    expect(resolveTtsScrollTargetSlot(items, 9)).toBe(2);
  });

  it('空列表或非法目标返回 null', () => {
    expect(resolveTtsScrollTargetSlot([], 1)).toBeNull();
    expect(resolveTtsScrollTargetSlot(items, Number.NaN)).toBeNull();
  });
});

describe('splitParagraphForTtsHighlight', () => {
  it('按区间切分为三段', () => {
    expect(splitParagraphForTtsHighlight('abcdef', 1, 4)).toEqual({
      before: 'a',
      active: 'bcd',
      after: 'ef',
    });
  });

  it('越界区间钳制到文本范围', () => {
    expect(splitParagraphForTtsHighlight('abc', -5, 99)).toEqual({
      before: '',
      active: 'abc',
      after: '',
    });
  });

  it('空文本或 start >= end 返回 null', () => {
    expect(splitParagraphForTtsHighlight('', 0, 2)).toBeNull();
    expect(splitParagraphForTtsHighlight('abc', 2, 2)).toBeNull();
    expect(splitParagraphForTtsHighlight('abc', 4, 8)).toBeNull();
    expect(splitParagraphForTtsHighlight('abc', 2, 1)).toBeNull();
  });
});

describe('isTargetInPagedRange', () => {
  const pageInfo = {
    chapterSlot: 1,
    paragraphIndex: 2,
    localCharOffset: 10,
    endParagraphIndex: 3,
    endLocalCharOffset: 5,
  };

  it('页内返回 true', () => {
    expect(isTargetInPagedRange(pageInfo, { chapterSlot: 1, paragraphIndex: 2, utf16Start: 10 })).toBe(true);
    expect(isTargetInPagedRange(pageInfo, { chapterSlot: 1, paragraphIndex: 2, utf16Start: 30 })).toBe(true);
    expect(isTargetInPagedRange(pageInfo, { chapterSlot: 1, paragraphIndex: 3, utf16Start: 4 })).toBe(true);
  });

  it('页前 / 页后 / 跨章 / 缺页信息返回 false', () => {
    expect(isTargetInPagedRange(null, { chapterSlot: 1, paragraphIndex: 2, utf16Start: 10 })).toBe(false);
    expect(isTargetInPagedRange(pageInfo, { chapterSlot: 0, paragraphIndex: 2, utf16Start: 10 })).toBe(false);
    expect(isTargetInPagedRange(pageInfo, { chapterSlot: 1, paragraphIndex: 2, utf16Start: 9 })).toBe(false);
    expect(isTargetInPagedRange(pageInfo, { chapterSlot: 1, paragraphIndex: 3, utf16Start: 5 })).toBe(false);
    expect(isTargetInPagedRange(pageInfo, { chapterSlot: 1, paragraphIndex: 4, utf16Start: 0 })).toBe(false);
    expect(isTargetInPagedRange(pageInfo, { chapterSlot: 1, paragraphIndex: 1, utf16Start: 0 })).toBe(false);
  });

  it('缺省 end 字段时仅校验页首下界', () => {
    const partial = { chapterSlot: 1, paragraphIndex: 2, localCharOffset: 10 };
    expect(isTargetInPagedRange(partial, { chapterSlot: 1, paragraphIndex: 4, utf16Start: 0 })).toBe(true);
    expect(isTargetInPagedRange(partial, { chapterSlot: 1, paragraphIndex: 2, utf16Start: 9 })).toBe(false);
  });

  it('非法坐标（NaN / 负章槽 / 负段号 / 负 utf16Start）直接返回 false', () => {
    expect(
      isTargetInPagedRange(pageInfo, {
        chapterSlot: -1,
        paragraphIndex: 2,
        utf16Start: 10,
      }),
    ).toBe(false);
    expect(
      isTargetInPagedRange(pageInfo, {
        chapterSlot: 1,
        paragraphIndex: -1,
        utf16Start: 10,
      }),
    ).toBe(false);
    expect(
      isTargetInPagedRange(pageInfo, {
        chapterSlot: 1,
        paragraphIndex: 2,
        utf16Start: -1,
      }),
    ).toBe(false);
    expect(
      isTargetInPagedRange(pageInfo, {
        chapterSlot: Number.NaN,
        paragraphIndex: 2,
        utf16Start: 10,
      }),
    ).toBe(false);
    expect(
      isTargetInPagedRange(pageInfo, {
        chapterSlot: 1,
        paragraphIndex: Number.NaN,
        utf16Start: 10,
      }),
    ).toBe(false);
    expect(
      isTargetInPagedRange(pageInfo, {
        chapterSlot: 1,
        paragraphIndex: 2,
        utf16Start: Number.NaN,
      }),
    ).toBe(false);
    expect(
      isTargetInPagedRange(pageInfo, {
        chapterSlot: 1,
        paragraphIndex: 2,
        utf16Start: -1,
      }),
    ).toBe(false);
  });
});
