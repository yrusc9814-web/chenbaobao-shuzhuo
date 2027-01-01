/**
 * 离线听书会话纯函数（VAN-430）。
 *
 * 纯 TypeScript，零 React Native / Expo 运行时依赖：
 * - 章节段落队列构造（过滤重复章名与空段，严格保留原始 paragraphIndex）；
 * - 朗读起点解析（命中当前段 / 跳过被过滤段回落）；
 * - 收听时长分片（逐片写入 recordActiveReadingTime，避免单次超上限截断）；
 * - 章节播完后的下一章槽位判定（含定时关闭「播完本章」）；
 * - 播放快照恢复（仅同书生效 + 跨书隔离 + 缺章回落）；
 * - 滚动模式防劫持跟随状态机（6 秒暂停窗口）；
 * - 滚动目标槽位查找、单段朗读句三段切分、分页页内范围判定。
 */
import type {
  TtsPlaybackParagraph,
  TtsPlaybackSnapshot,
  TtsSleepTimerPreset,
} from '../../modules/glint-tts/src';
import { classifyChapterParagraphs, findScrollSlotForParagraphIndex } from './reader-typography';

/** 滚动模式用户手动翻动后的自动跟随暂停时长（ms）。 */
export const TTS_SCROLL_FOLLOW_PAUSE_MS = 6000;

/** 收听时长单次写入上限（与 `MAX_ACTIVE_SECONDS_PER_FLUSH` 对齐）。 */
const MAX_LISTENING_CHUNK_SECONDS = 600;
const DEFAULT_LISTENING_CHUNK_SECONDS = 60;

/** 定时关闭预设 → 分钟数（`off` 与 `end_of_chapter` 返回 0）。 */
export function resolveTtsSleepTimerMinutes(preset: TtsSleepTimerPreset): number {
  switch (preset) {
    case '15m':
      return 15;
    case '30m':
      return 30;
    case '45m':
      return 45;
    case '60m':
      return 60;
    default:
      return 0;
  }
}

/**
 * 构造某一章的朗读段落队列。
 *
 * - 走 `classifyChapterParagraphs` 过滤 `hidden === true` 的重复章名；
 * - 过滤 `text.trim().length === 0` 的空段；
 * - **严格保留原始 `paragraphIndex`**，绝不重新编号，保证与原位回传的
 *   `paragraphIndex` 与阅读器正文 / 划线 / 分页切片完全对齐。
 */
export function buildTtsChapterParagraphs(
  chapterTitle: string,
  paragraphs: readonly string[],
  options?: { readonly evidenceParagraphIndex?: number | null },
): readonly TtsPlaybackParagraph[] {
  const metas = classifyChapterParagraphs(chapterTitle, paragraphs, options);
  const output: TtsPlaybackParagraph[] = [];
  for (let index = 0; index < paragraphs.length; index += 1) {
    if (metas[index]?.hidden === true) {
      continue;
    }
    const text = paragraphs[index] ?? '';
    if (text.trim().length === 0) {
      continue;
    }
    output.push({ paragraphIndex: index, text });
  }
  return output;
}

/**
 * 解析朗读起点。
 *
 * - 空队列返回 `null`；
 * - 命中 `paragraphIndex === currentParagraphIndex`：偏移钳制在
 *   `[0, Math.max(0, text.length - 1)]`；
 * - 当前段被过滤（如重复章名）：回落到首个 `paragraphIndex > currentParagraphIndex` 的段落段首，
 *   仍无则回落到队列首段段首。
 */
export function resolveTtsStartPosition(input: {
  readonly paragraphs: readonly TtsPlaybackParagraph[];
  readonly currentParagraphIndex: number;
  readonly currentLocalCharOffset?: number;
}): { readonly startParagraphIndex: number; readonly startUtf16Offset: number } | null {
  const { paragraphs } = input;
  if (paragraphs.length === 0) {
    return null;
  }
  const currentIndex = Number.isFinite(input.currentParagraphIndex)
    ? Math.floor(input.currentParagraphIndex)
    : 0;
  const exact = paragraphs.find((paragraph) => paragraph.paragraphIndex === currentIndex);
  if (exact !== undefined) {
    const maxOffset = Math.max(0, exact.text.length - 1);
    const rawOffset = input.currentLocalCharOffset;
    const offset =
      typeof rawOffset === 'number' && Number.isFinite(rawOffset)
        ? Math.min(maxOffset, Math.max(0, Math.floor(rawOffset)))
        : 0;
    return { startParagraphIndex: exact.paragraphIndex, startUtf16Offset: offset };
  }
  const next = paragraphs.find((paragraph) => paragraph.paragraphIndex > currentIndex);
  if (next !== undefined) {
    return { startParagraphIndex: next.paragraphIndex, startUtf16Offset: 0 };
  }
  const first = paragraphs[0];
  if (first === undefined) {
    return null;
  }
  return { startParagraphIndex: first.paragraphIndex, startUtf16Offset: 0 };
}

/**
 * 把收听秒数拆分为正整数分片（默认 60 秒一片，单片不超过 600 秒）。
 *
 * 非正数或非有限数返回 `[]`；正数向下取整后按 `maxChunkSeconds` 切分，
 * 用于逐片写入 `recordActiveReadingTime`（避免超过单次上限被截断，
 * 同时正确触发当日 180 秒阅读奖励）。
 */
export function chunkListeningSeconds(
  totalSeconds: number,
  maxChunkSeconds: number = DEFAULT_LISTENING_CHUNK_SECONDS,
): readonly number[] {
  if (
    typeof totalSeconds !== 'number' ||
    !Number.isFinite(totalSeconds) ||
    totalSeconds <= 0
  ) {
    return [];
  }
  const total = Math.floor(totalSeconds);
  if (total <= 0) {
    return [];
  }
  const rawChunk =
    typeof maxChunkSeconds === 'number' && Number.isFinite(maxChunkSeconds) && maxChunkSeconds > 0
      ? Math.floor(maxChunkSeconds)
      : DEFAULT_LISTENING_CHUNK_SECONDS;
  const chunkSize = Math.max(1, Math.min(MAX_LISTENING_CHUNK_SECONDS, rawChunk));
  const chunks: number[] = [];
  let remaining = total;
  while (remaining > 0) {
    const chunk = Math.min(chunkSize, remaining);
    chunks.push(chunk);
    remaining -= chunk;
  }
  return chunks;
}

/**
 * 章节播完后的下一章槽位：
 * - 定时关闭「播完本章」触发 → `null`；
 * - `currentSlot + 1 < totalChapters` → `currentSlot + 1`；
 * - 否则（末章）→ `null`。
 */
export function resolveNextChapterSlotForTts(
  currentSlot: number,
  totalChapters: number,
  stoppedBySleepTimer: boolean,
): number | null {
  if (stoppedBySleepTimer === true) {
    return null;
  }
  if (
    !Number.isFinite(currentSlot) ||
    !Number.isFinite(totalChapters) ||
    totalChapters <= 0
  ) {
    return null;
  }
  const slot = Math.floor(currentSlot);
  if (slot < 0) {
    return null;
  }
  const next = slot + 1;
  return next < totalChapters ? next : null;
}

/**
 * 判断播放快照能否恢复到当前书。
 *
 * - 仅 `snapshot !== null && snapshot.bookId === input.bookId` 时生效；
 * - `isActiveSession`：`playing` / `paused` / `loading` 为 `true`；
 * - 优先按 `snapshot.chapterIndex` 在 `chapters` 中匹配真实章号得到 `chapterSlot`，
 *   回退校验 `snapshot.chapterSlot`；跨书或找不到章节返回 `null`；
 * - `paragraphIndex` 与 `localCharOffset` 合法钳制。
 */
export function shouldRestoreFromTtsSnapshot(input: {
  readonly snapshot: TtsPlaybackSnapshot | null;
  readonly bookId: string;
  readonly chapters: readonly { readonly chapterIndex: number; readonly paragraphCount: number }[];
}): {
  readonly chapterSlot: number;
  readonly paragraphIndex: number;
  readonly localCharOffset: number;
  readonly isActiveSession: boolean;
} | null {
  const { snapshot, bookId, chapters } = input;
  if (snapshot === null || snapshot.bookId !== bookId) {
    return null;
  }
  if (chapters.length === 0) {
    return null;
  }
  let chapterSlot = -1;
  if (typeof snapshot.chapterIndex === 'number' && Number.isFinite(snapshot.chapterIndex)) {
    const targetChapterIndex = Math.floor(snapshot.chapterIndex);
    chapterSlot = chapters.findIndex((chapter) => chapter.chapterIndex === targetChapterIndex);
  }
  if (chapterSlot < 0) {
    if (
      typeof snapshot.chapterSlot === 'number' &&
      Number.isFinite(snapshot.chapterSlot) &&
      snapshot.chapterSlot >= 0 &&
      snapshot.chapterSlot < chapters.length
    ) {
      chapterSlot = Math.floor(snapshot.chapterSlot);
    }
  }
  if (chapterSlot < 0 || chapterSlot >= chapters.length) {
    return null;
  }
  const paragraphCount = chapters[chapterSlot]?.paragraphCount ?? 0;
  const rawParagraph = snapshot.paragraphIndex;
  const paragraphIndex =
    paragraphCount <= 0
      ? 0
      : Number.isFinite(rawParagraph)
        ? Math.min(paragraphCount - 1, Math.max(0, Math.floor(rawParagraph)))
        : 0;
  const rawLocalOffset = snapshot.localCharOffset;
  const localCharOffset =
    typeof rawLocalOffset === 'number' && Number.isFinite(rawLocalOffset)
      ? Math.max(0, Math.floor(rawLocalOffset))
      : 0;
  const isActiveSession =
    snapshot.state === 'playing' || snapshot.state === 'paused' || snapshot.state === 'loading';
  return { chapterSlot, paragraphIndex, localCharOffset, isActiveSession };
}

/**
 * 解析可恢复的朗读位置：仅接受带合法 bookId 的快照，并经
 * `shouldRestoreFromTtsSnapshot` 精确换算章槽 / 段落 / 段内偏移。
 */
export function resolveRestoredTtsPosition(
  chapters: readonly { readonly chapterIndex: number; readonly paragraphCount: number }[],
  snapshot: TtsPlaybackSnapshot | null,
): {
  readonly chapterSlot: number;
  readonly paragraphIndex: number;
  readonly localCharOffset: number;
  readonly isActiveSession: boolean;
} | null {
  if (snapshot === null || typeof snapshot.bookId !== 'string' || snapshot.bookId.length === 0) {
    return null;
  }
  return shouldRestoreFromTtsSnapshot({
    snapshot,
    bookId: snapshot.bookId,
    chapters,
  });
}

/* ------------------------------------------------------------------ */
/* 滚动模式防劫持跟随                                                    */
/* ------------------------------------------------------------------ */

/** 滚动模式自动跟随状态（仅记暂停截止时刻）。 */
export interface TtsScrollFollowState {
  readonly pausedUntilMs: number;
}

/** 用户手动翻动：暂停自动跟随（默认 6 秒）。 */
export function pauseTtsScrollFollow(
  nowMs: number,
  durationMs: number = TTS_SCROLL_FOLLOW_PAUSE_MS,
): TtsScrollFollowState {
  const duration =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
      ? durationMs
      : TTS_SCROLL_FOLLOW_PAUSE_MS;
  return { pausedUntilMs: nowMs + duration };
}

/** 恢复自动跟随。 */
export function resumeTtsScrollFollow(): TtsScrollFollowState {
  return { pausedUntilMs: 0 };
}

/** 当前是否处于自动跟随暂停窗口内。 */
export function isTtsScrollFollowPaused(state: TtsScrollFollowState, nowMs: number): boolean {
  return state.pausedUntilMs > nowMs;
}

/**
 * 朗读段落在滚动列表中的槽位；找不到（空列表 / 非法目标）返回 `null`。
 * 真正的槽位查找在纯函数 `findScrollSlotForParagraphIndex` 内完成，
 * 阅读器组件层不再重复出现 `slot < 0` / `slot <= 0` 判定。
 */
export function resolveTtsScrollTargetSlot(
  items: readonly { readonly index: number }[],
  targetParagraphIndex: number,
): number | null {
  const slot = findScrollSlotForParagraphIndex(items, targetParagraphIndex);
  return slot < 0 ? null : slot;
}

/* ------------------------------------------------------------------ */
/* 单段句内高亮切分                                                      */
/* ------------------------------------------------------------------ */

/**
 * 将单段文本按 `[utf16Start, utf16End)` 安全切分为三段。
 * 越界钳制到 `[0, text.length]`；`start >= end` 或空文本返回 `null`。
 */
export function splitParagraphForTtsHighlight(
  text: string,
  utf16Start: number,
  utf16End: number,
): { readonly before: string; readonly active: string; readonly after: string } | null {
  if (typeof text !== 'string' || text.length === 0) {
    return null;
  }
  const rawStart = Number.isFinite(utf16Start) ? Math.floor(utf16Start) : 0;
  const rawEnd = Number.isFinite(utf16End) ? Math.floor(utf16End) : 0;
  const start = Math.max(0, Math.min(text.length, rawStart));
  const end = Math.max(0, Math.min(text.length, rawEnd));
  if (start >= end) {
    return null;
  }
  return {
    before: text.slice(0, start),
    active: text.slice(start, end),
    after: text.slice(end),
  };
}

/* ------------------------------------------------------------------ */
/* 分页页内范围判定                                                      */
/* ------------------------------------------------------------------ */

/**
 * 判断当前朗读句起点 `(chapterSlot, paragraphIndex, utf16Start)` 是否落在当前分页页内。
 *
 * - `pageInfo === null` 或跨章：`false`（需要翻页）；
 * - 起点早于页首锚点：`false`；
 * - 页末字段齐全且起点越过页末：`false`；
 * - 其余：`true`（避免 60ms 高频进度事件重复重定位分页）。
 */
export function isTargetInPagedRange(
  pageInfo: {
    readonly chapterSlot: number;
    readonly paragraphIndex: number;
    readonly localCharOffset: number;
    readonly endParagraphIndex?: number;
    readonly endLocalCharOffset?: number;
  } | null,
  target: {
    readonly chapterSlot: number;
    readonly paragraphIndex: number;
    readonly utf16Start: number;
  },
): boolean {
  if (
    !Number.isFinite(target.chapterSlot) ||
    !Number.isFinite(target.paragraphIndex) ||
    !Number.isFinite(target.utf16Start) ||
    target.chapterSlot < 0 ||
    target.paragraphIndex < 0 ||
    target.utf16Start < 0
  ) {
    // 非法坐标（NaN / 负章槽 / 负段号 / 负偏移）一律判定不在页内，避免污染分页定位。
    return false;
  }
  if (pageInfo === null) {
    return false;
  }
  if (pageInfo.chapterSlot !== target.chapterSlot) {
    return false;
  }
  if (target.paragraphIndex < pageInfo.paragraphIndex) {
    return false;
  }
  if (
    target.paragraphIndex === pageInfo.paragraphIndex &&
    target.utf16Start < pageInfo.localCharOffset
  ) {
    return false;
  }
  if (pageInfo.endParagraphIndex !== undefined) {
    if (target.paragraphIndex > pageInfo.endParagraphIndex) {
      return false;
    }
    if (
      target.paragraphIndex === pageInfo.endParagraphIndex &&
      pageInfo.endLocalCharOffset !== undefined &&
      target.utf16Start >= pageInfo.endLocalCharOffset
    ) {
      return false;
    }
  }
  return true;
}
