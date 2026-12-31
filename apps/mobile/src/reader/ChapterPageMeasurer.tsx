/**
 * 精确分页隐藏测量层（VAN-320 阶段 3A）。
 *
 * 职责：
 * - 用与阅读正文完全一致的 `<ReaderBodyText family={fontFamily} maxFontSizeMultiplier={0}>`
 *   在隐藏层里（`position: 'absolute'` + `opacity: 0` + `pointerEvents="none"`，保持真实宽度，
 *   绝不 `display: 'none'`）按真实排版宽度调用 RN `<Text onTextLayout>` 实测每段行数与行宽；
 * - `convertTextLayoutLinesToMeasuredLines`：把 `onTextLayout.lines` 转为有序 UTF-16
 *   `MeasuredReaderLine[]`（与 `String.slice` 一致的 code unit 偏移，正确处理代理对 / emoji）；
 * - 优先测量锚点段落前后窗口（`anchor - 2 .. anchor + 2`）迅速产出 `complete: false`
 *   的可用分页，随后以 `setTimeout(0)` 让出主线程、按小批次补测其余段落，
 *   全部测完产出 `complete: true` 并写入有界 LRU（上限 8 章）；
 * - 命中完整缓存时首帧直接回调缓存结果，不重复测量；换章 / 换布局参数时取消旧任务重新测量，
 *   卸载后清理定时器且不再回调。
 *
 * 纯函数与常量全部导出，便于 Node Vitest 直接覆盖；不依赖任何非测试生产辅助文件。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { NativeSyntheticEvent, TextLayoutEventData } from 'react-native';

import type { ReaderFontFamily } from '../db/app-meta';
import type { ReaderChapterContent } from '../db/reader-store';
import { ReaderBodyText } from './ReaderBodyText';
import {
  buildPaginationCacheKey,
  normalizeMeasuredLines,
  paginateMeasuredLines,
  type MeasuredReaderLine,
  type ReaderPage,
} from './reader-pagination';
import { formatParagraphDisplayText, READER_FIRST_LINE_INDENT } from './reader-typography';

/* ------------------------------------------------------------------ */
/* 布局常量与纯工具                                                    */
/* ------------------------------------------------------------------ */

/** 正文左右页边距（与滚动模式一致）。 */
export const READER_BODY_PADDING_H = 22;
/** 正文行高比例。 */
export const READER_LINE_HEIGHT_RATIO = 1.68;
/** 段落间距（默认值；可在 props 覆盖）。 */
export const READER_PARAGRAPH_GAP = 18;
/** 页底微信息条（章名 + 页码）固定预留高度。 */
export const PAGED_FOOTER_HEIGHT = 32;
/** 整章分页 LRU 缓存上限（章数）。 */
export const CHAPTER_PAGINATION_CACHE_LIMIT = 8;

/** 正文行高：`Math.round(fontSize * 1.68)`。 */
export function resolveReaderLineHeight(fontSize: number): number {
  return Math.round(fontSize * READER_LINE_HEIGHT_RATIO);
}

/** 正文可用内容宽：扣除左右页边距，至少 1。 */
export function resolveReaderContentWidth(viewportWidth: number): number {
  return Math.max(1, viewportWidth - 2 * READER_BODY_PADDING_H);
}

/** 分页首页章节标题字号：`Math.round(fontSize * 1.28)`。 */
export function resolvePagedTitleFontSize(fontSize: number): number {
  return Math.round(fontSize * 1.28);
}

/** 分页首页章节标题行高：`Math.round(titleFontSize * 1.36)`。 */
export function resolvePagedTitleLineHeight(fontSize: number): number {
  return Math.round(resolvePagedTitleFontSize(fontSize) * 1.36);
}

/**
 * 分页首页标题块高度：
 * eyebrow 15 + title marginTop 10 + title 行高 + 底部 12 + hairline 1。
 */
export function resolvePagedHeaderHeight(fontSize: number): number {
  return 15 + 10 + resolvePagedTitleLineHeight(fontSize) + 12 + 1;
}

/**
 * 隐藏段落签名：有效整数索引升序去重后以 `,` 连接；空 / undefined 返回 `''`。
 * PagedReaderView 复用同一规则，两侧必须完全一致（缓存键敏感字段）。
 */
export function computeHiddenParagraphSignature(
  indices: ReadonlySet<number> | undefined,
): string {
  if (indices === undefined || indices.size === 0) {
    return '';
  }
  const sorted: number[] = [];
  for (const value of indices) {
    if (Number.isInteger(value)) {
      sorted.push(value);
    }
  }
  sorted.sort((a, b) => a - b);
  const deduped: number[] = [];
  for (const value of sorted) {
    if (deduped[deduped.length - 1] !== value) {
      deduped.push(value);
    }
  }
  return deduped.join(',');
}

/* ------------------------------------------------------------------ */
/* onTextLayout → MeasuredReaderLine                                   */
/* ------------------------------------------------------------------ */

/** RN `onTextLayout` 单行最小结构（真实 `TextLayoutLine` 结构兼容）。 */
export interface TextLayoutLineLike {
  readonly text?: string;
  readonly x?: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * 把 RN `onTextLayout.lines` 转为有序 UTF-16 `MeasuredReaderLine[]`。
 *
 * - 按 `line.text` 的 UTF-16 code unit 长度推进 `charStart / charEnd`
 *   （与 `String.prototype.slice` 一致，emoji / 代理对长度为 2）；
 * - `top` 相对首行 `y` 归零，`bottom = top + height`，`width` 保留；
 * - 字符区间越界钳制到 `paragraphText.length`，超出的行忽略；
 * - 空段 / 空 `layoutLines` 返回 `[]`；缺 `text` 的行不推进游标（交由
 *   `normalizeMeasuredLines` 的段尾补齐兜底），保证与归一化协同零丢字零重字；
 * - `prefixLen`（默认 0）：展示文本前置的缩进字符数（如 2 个全角空格）。
 *   展示坐标按 `lineText.length` 推进后减去前缀映射回原始段落 UTF-16 区间，
 *   `charStart/charEnd` 始终落在原始段落坐标系（绝不在 data 中塞入缩进字符）；
 *   窄屏下物理行完全落在前缀内（纯缩进首行）时不丢弃其高度，累计后并入下一条
 *   含真实正文的物理行的 `height` 与 `top`（保证 `bottom - top` = 物理行高之和）。
 *   无前缀（`prefixLen = 0`）时逻辑与旧实现 100% 等价。
 */
export function convertTextLayoutLinesToMeasuredLines(
  paragraphIndex: number,
  paragraphText: string,
  layoutLines: readonly TextLayoutLineLike[],
  prefixLen = 0,
): MeasuredReaderLine[] {
  if (paragraphText.length === 0 || layoutLines.length === 0) {
    return [];
  }
  const safePrefixLen =
    Number.isFinite(prefixLen) && prefixLen > 0 ? Math.floor(prefixLen) : 0;
  const displayLength = safePrefixLen + paragraphText.length;
  const firstLine = layoutLines[0];
  const baseY = firstLine !== undefined && Number.isFinite(firstLine.y) ? firstLine.y : 0;
  const output: MeasuredReaderLine[] = [];
  let displayCursor = 0;
  let pendingPrefixHeight = 0;
  let pendingPrefixTop: number | null = null;
  for (const layoutLine of layoutLines) {
    if (displayCursor >= displayLength) {
      break;
    }
    const lineText = typeof layoutLine.text === 'string' ? layoutLine.text : '';
    if (lineText.length <= 0) {
      continue;
    }
    const displayStart = displayCursor;
    const displayEnd = Math.min(displayLength, displayCursor + lineText.length);
    displayCursor = displayEnd;
    const height =
      Number.isFinite(layoutLine.height) && layoutLine.height >= 0 ? layoutLine.height : 0;
    const width =
      Number.isFinite(layoutLine.width) && layoutLine.width >= 0 ? layoutLine.width : 0;
    const y = Number.isFinite(layoutLine.y) ? layoutLine.y : baseY;
    const lineTop = y - baseY;
    if (displayEnd <= safePrefixLen) {
      // 物理行完全落在缩进前缀内（窄屏纯缩进首行）：保留其行高，累计待并入下一条正文行。
      pendingPrefixHeight += height;
      if (pendingPrefixTop === null) {
        pendingPrefixTop = lineTop;
      }
      continue;
    }
    const origStart = Math.max(
      0,
      Math.min(paragraphText.length, displayStart - safePrefixLen),
    );
    const origEnd = Math.max(0, Math.min(paragraphText.length, displayEnd - safePrefixLen));
    const charStart = Math.min(origStart, origEnd);
    const charEnd = origEnd;
    const mergedHeight = height + pendingPrefixHeight;
    const top = pendingPrefixTop === null ? lineTop : pendingPrefixTop;
    pendingPrefixHeight = 0;
    pendingPrefixTop = null;
    output.push({
      paragraphIndex,
      charStart,
      charEnd,
      top,
      bottom: top + mergedHeight,
      height: mergedHeight,
      width,
    });
  }
  return output;
}

/* ------------------------------------------------------------------ */
/* 整章分页 LRU 缓存（有界 8 章）                                       */
/* ------------------------------------------------------------------ */

export interface MeasuredChapterPages {
  readonly chapterId: string;
  readonly contentHash: string;
  readonly pages: readonly ReaderPage[];
  readonly normalizedLines: readonly MeasuredReaderLine[];
  readonly cacheKey: string;
  readonly complete: boolean;
  /** 测量时使用的 U+3000 表意空格能力（旧缓存条目无此字段时视为不匹配）。 */
  readonly supportsIdeographicSpace: boolean;
}

const chapterPaginationCache = new Map<string, MeasuredChapterPages>();

/** 读取完整分页缓存；命中后把该项移到最新（LRU）。 */
export function getCachedChapterPages(cacheKey: string): MeasuredChapterPages | null {
  const hit = chapterPaginationCache.get(cacheKey);
  if (hit === undefined) {
    return null;
  }
  chapterPaginationCache.delete(cacheKey);
  chapterPaginationCache.set(cacheKey, hit);
  return hit;
}

/** 写入分页缓存（只应写完整结果）；超出上限时淘汰最久未使用项。 */
export function setCachedChapterPages(cacheKey: string, result: MeasuredChapterPages): void {
  chapterPaginationCache.delete(cacheKey);
  chapterPaginationCache.set(cacheKey, result);
  while (chapterPaginationCache.size > CHAPTER_PAGINATION_CACHE_LIMIT) {
    const oldest = chapterPaginationCache.keys().next();
    if (oldest.done === true) {
      break;
    }
    chapterPaginationCache.delete(oldest.value);
  }
}

/** 清空分页缓存（测试与退出阅读器时使用）。 */
export function clearChapterPaginationCache(): void {
  chapterPaginationCache.clear();
}

/** 当前缓存条目数（测试用）。 */
export function getChapterPaginationCacheSize(): number {
  return chapterPaginationCache.size;
}

/* ------------------------------------------------------------------ */
/* 测量会话工具                                                        */
/* ------------------------------------------------------------------ */

interface BuildMeasuredPagesInput {
  readonly chapter: ReaderChapterContent;
  readonly cacheKey: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly paragraphGap: number;
  readonly headerHeight: number;
  readonly footerHeight: number;
  readonly hiddenParagraphIndices?: ReadonlySet<number>;
  readonly indentedParagraphIndices?: ReadonlySet<number>;
  readonly supportsIdeographicSpace: boolean;
}

function buildMeasuredChapterPages(
  input: BuildMeasuredPagesInput,
  measured: ReadonlyMap<number, readonly MeasuredReaderLine[]>,
  complete: boolean,
): MeasuredChapterPages {
  const collected: MeasuredReaderLine[] = [];
  const indices = [...measured.keys()].sort((a, b) => a - b);
  for (const index of indices) {
    const lines = measured.get(index);
    if (lines === undefined) {
      continue;
    }
    for (const line of lines) {
      collected.push(line);
    }
  }
  const normalizedLines = normalizeMeasuredLines(input.chapter.paragraphs, collected);
  const pages = paginateMeasuredLines({
    paragraphs: input.chapter.paragraphs,
    lines: normalizedLines,
    viewportWidth: input.viewportWidth,
    viewportHeight: input.viewportHeight,
    fontSize: input.fontSize,
    lineHeight: input.lineHeight,
    paragraphGap: input.paragraphGap,
    headerHeight: input.headerHeight,
    footerHeight: input.footerHeight,
    hiddenParagraphIndices: input.hiddenParagraphIndices,
    indentedParagraphIndices: input.indentedParagraphIndices,
    contentWidth: resolveReaderContentWidth(input.viewportWidth),
  });
  return {
    chapterId: input.chapter.id,
    contentHash: input.chapter.contentHash,
    pages,
    normalizedLines,
    cacheKey: input.cacheKey,
    complete,
    supportsIdeographicSpace: input.supportsIdeographicSpace,
  };
}

/** 优先测量锚点前后窗口半径（anchor-2 .. anchor+2）。 */
const MEASURE_PRIORITY_RADIUS = 2;
/** 后台补测每批段落数（2~4）。 */
const MEASURE_BATCH_SIZE = 3;
/** 后台补测让出主线程的延迟（毫秒）。 */
const MEASURE_YIELD_MS = 0;

interface MeasureSession {
  readonly token: number;
  readonly params: BuildMeasuredPagesInput;
  readonly measured: Map<number, MeasuredReaderLine[]>;
  readonly remaining: number[];
  pending: Set<number>;
  emittedPartial: boolean;
  finished: boolean;
}

interface RenderedBatch {
  readonly token: number;
  readonly indices: readonly number[];
}

/* ------------------------------------------------------------------ */
/* 组件                                                                */
/* ------------------------------------------------------------------ */

export interface ChapterPageMeasurerProps {
  readonly bookId: string;
  readonly chapter: ReaderChapterContent;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly fontSize: number;
  readonly fontFamily: ReaderFontFamily;
  readonly paragraphGap?: number;
  readonly headerHeight: number;
  readonly footerHeight: number;
  readonly fontScale?: number;
  readonly pixelRatio?: number;
  readonly anchorParagraphIndex?: number;
  /** 正文行高（省略按 `resolveReaderLineHeight(fontSize)`）。 */
  readonly lineHeight?: number;
  /** 是否启用首行缩进（省略按 true）。 */
  readonly firstLineIndent?: boolean;
  /** 被隐藏的段落索引（不渲染、不测量、不等待）。 */
  readonly hiddenParagraphIndices?: ReadonlySet<number>;
  /** 需要首行缩进的段落索引。 */
  readonly indentedParagraphIndices?: ReadonlySet<number>;
  /** 正文字体是否支持 U+3000 表意空格（省略按 true）；false 时用透明 sans-serif 兜底缩进。 */
  readonly supportsIdeographicSpace?: boolean;
  /** 隐藏段落签名（省略时由 hiddenParagraphIndices 计算）。 */
  readonly hiddenParagraphSignature?: string;
  readonly onMeasured: (result: MeasuredChapterPages) => void;
}

/**
 * 隐藏测量层：只渲染当前批次的段落文本用于 `onTextLayout` 实测，不占文档流。
 */
export function ChapterPageMeasurer({
  bookId,
  chapter,
  viewportWidth,
  viewportHeight,
  fontSize,
  fontFamily,
  paragraphGap: paragraphGapProp,
  headerHeight,
  footerHeight,
  fontScale,
  pixelRatio,
  anchorParagraphIndex,
  lineHeight: lineHeightProp,
  firstLineIndent: firstLineIndentProp,
  hiddenParagraphIndices,
  indentedParagraphIndices,
  supportsIdeographicSpace: supportsIdeographicSpaceProp,
  hiddenParagraphSignature: hiddenParagraphSignatureProp,
  onMeasured,
}: ChapterPageMeasurerProps): ReactElement | null {
  const paragraphGap = paragraphGapProp ?? READER_PARAGRAPH_GAP;
  const lineHeight = lineHeightProp ?? resolveReaderLineHeight(fontSize);
  const firstLineIndent = firstLineIndentProp ?? true;
  const supportsIdeographicSpace = supportsIdeographicSpaceProp ?? true;
  const hiddenParagraphSignature =
    hiddenParagraphSignatureProp ?? computeHiddenParagraphSignature(hiddenParagraphIndices);
  const effectiveFontScale = fontScale ?? 1;
  const effectivePixelRatio = pixelRatio ?? 1;
  const cacheKey = buildPaginationCacheKey({
    bookId,
    chapterId: chapter.id,
    chapterContentHash: chapter.contentHash,
    viewportWidth,
    viewportHeight,
    fontSize,
    lineHeight,
    paragraphGap,
    fontFamily,
    fontScale: effectiveFontScale,
    pixelRatio: effectivePixelRatio,
    firstLineIndent,
    hiddenParagraphSignature,
  });

  const [batchState, setBatchState] = useState<RenderedBatch>({ token: 0, indices: [] });
  const sessionRef = useRef<MeasureSession | null>(null);
  const tokenRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onMeasuredRef = useRef(onMeasured);

  useEffect(() => {
    onMeasuredRef.current = onMeasured;
  });

  const finishSession = useCallback((session: MeasureSession): void => {
    if (sessionRef.current !== session) {
      return;
    }
    session.finished = true;
    sessionRef.current = null;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setBatchState({ token: session.token, indices: [] });
    const result = buildMeasuredChapterPages(session.params, session.measured, true);
    setCachedChapterPages(session.params.cacheKey, result);
    onMeasuredRef.current(result);
  }, []);

  const emitPartial = useCallback((session: MeasureSession): void => {
    if (sessionRef.current !== session || session.finished) {
      return;
    }
    const result = buildMeasuredChapterPages(session.params, session.measured, false);
    onMeasuredRef.current(result);
  }, []);

  const handleParagraphLayout = useCallback(
    (
      token: number,
      paragraphIndex: number,
      event: NativeSyntheticEvent<TextLayoutEventData>,
    ): void => {
      const session = sessionRef.current;
      if (session === null || session.token !== token || session.finished) {
        return;
      }
      if (!session.pending.has(paragraphIndex)) {
        return;
      }
      const text = session.params.chapter.paragraphs[paragraphIndex] ?? '';
      const indentPrefixLen =
        session.params.indentedParagraphIndices?.has(paragraphIndex) === true
          ? READER_FIRST_LINE_INDENT.length
          : 0;
      const lines = convertTextLayoutLinesToMeasuredLines(
        paragraphIndex,
        text,
        event.nativeEvent.lines,
        indentPrefixLen,
      );
      session.measured.set(paragraphIndex, lines);
      session.pending.delete(paragraphIndex);
      if (session.pending.size > 0) {
        return;
      }
      if (session.remaining.length === 0) {
        finishSession(session);
        return;
      }
      if (!session.emittedPartial) {
        session.emittedPartial = true;
        emitPartial(session);
      }
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (sessionRef.current !== session || session.finished) {
          return;
        }
        const nextIndices = session.remaining.splice(0, MEASURE_BATCH_SIZE);
        if (nextIndices.length === 0) {
          finishSession(session);
          return;
        }
        session.pending = new Set(nextIndices);
        setBatchState({ token: session.token, indices: nextIndices });
      }, MEASURE_YIELD_MS);
    },
    [emitPartial, finishSession],
  );

  useEffect(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    tokenRef.current += 1;
    const token = tokenRef.current;
    sessionRef.current = null;
    setBatchState({ token, indices: [] });

    const params: BuildMeasuredPagesInput = {
      chapter,
      cacheKey,
      viewportWidth,
      viewportHeight,
      fontSize,
      lineHeight,
      paragraphGap,
      headerHeight,
      footerHeight,
      hiddenParagraphIndices,
      indentedParagraphIndices,
      supportsIdeographicSpace,
    };

    const cached = getCachedChapterPages(cacheKey);
    if (
      cached !== null &&
      cached.complete &&
      cached.supportsIdeographicSpace === supportsIdeographicSpace
    ) {
      onMeasuredRef.current(cached);
      return;
    }

    const paragraphs = chapter.paragraphs;
    const allIndices: number[] = [];
    for (let index = 0; index < paragraphs.length; index += 1) {
      // 隐藏段不渲染、不测量、不等待。
      if (hiddenParagraphIndices?.has(index) === true) {
        continue;
      }
      if ((paragraphs[index] ?? '').length > 0) {
        allIndices.push(index);
      }
    }

    const measured = new Map<number, MeasuredReaderLine[]>();
    if (allIndices.length === 0) {
      const emptyResult = buildMeasuredChapterPages(params, measured, true);
      setCachedChapterPages(cacheKey, emptyResult);
      onMeasuredRef.current(emptyResult);
      return;
    }

    const rawAnchor = anchorParagraphIndex ?? 0;
    const anchor = Number.isFinite(rawAnchor)
      ? Math.min(paragraphs.length - 1, Math.max(0, Math.floor(rawAnchor)))
      : 0;
    const priority: number[] = [];
    const windowStart = Math.max(0, anchor - MEASURE_PRIORITY_RADIUS);
    const windowEnd = Math.min(paragraphs.length - 1, anchor + MEASURE_PRIORITY_RADIUS);
    for (let index = windowStart; index <= windowEnd; index += 1) {
      if (hiddenParagraphIndices?.has(index) === true) {
        continue;
      }
      if ((paragraphs[index] ?? '').length > 0) {
        priority.push(index);
      }
    }
    if (priority.length === 0) {
      const firstNonEmpty = allIndices[0];
      if (firstNonEmpty !== undefined) {
        priority.push(firstNonEmpty);
      }
    }
    const prioritySet = new Set(priority);
    const remaining = allIndices.filter((index) => !prioritySet.has(index));

    const session: MeasureSession = {
      token,
      params,
      measured,
      remaining,
      pending: new Set(priority),
      emittedPartial: false,
      finished: false,
    };
    sessionRef.current = session;
    setBatchState({ token, indices: priority });

    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      session.finished = true;
      if (sessionRef.current === session) {
        sessionRef.current = null;
      }
    };
    // chapter 的正文内容由 contentHash 标识；不在依赖里放数组引用，避免父级重渲染打断测量。
  }, [
    bookId,
    chapter.id,
    chapter.contentHash,
    viewportWidth,
    viewportHeight,
    fontSize,
    fontFamily,
    paragraphGap,
    headerHeight,
    footerHeight,
    effectiveFontScale,
    effectivePixelRatio,
    anchorParagraphIndex,
    cacheKey,
    lineHeight,
    firstLineIndent,
    hiddenParagraphSignature,
    hiddenParagraphIndices,
    indentedParagraphIndices,
    supportsIdeographicSpace,
    handleParagraphLayout,
  ]);

  if (batchState.indices.length === 0) {
    return null;
  }
  const contentWidth = resolveReaderContentWidth(viewportWidth);
  return (
    <View style={[styles.measureLayer, { width: contentWidth }]}>
      {batchState.indices.map((paragraphIndex) => {
        const text = chapter.paragraphs[paragraphIndex] ?? '';
        const indented = indentedParagraphIndices?.has(paragraphIndex) === true;
        return (
          <ReaderBodyText
            key={`${batchState.token}:${paragraphIndex}`}
            family={fontFamily}
            maxFontSizeMultiplier={0}
            textBreakStrategy="simple"
            onTextLayout={(event) => {
              handleParagraphLayout(batchState.token, paragraphIndex, event);
            }}
            style={{ width: contentWidth, fontSize, lineHeight }}
          >
            {indented && supportsIdeographicSpace === false ? (
              <>
                <Text style={{ fontFamily: 'sans-serif', opacity: 0 }}>
                  {READER_FIRST_LINE_INDENT}
                </Text>
                {text}
              </>
            ) : indented ? (
              formatParagraphDisplayText(text, true)
            ) : (
              text
            )}
          </ReaderBodyText>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  measureLayer: {
    position: 'absolute',
    top: 0,
    left: 0,
    opacity: 0,
    pointerEvents: 'none',
    zIndex: -1,
  },
});
