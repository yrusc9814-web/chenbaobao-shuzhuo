/**
 * 分页模式朗读逐句高亮几何（VAN-430）。
 *
 * 纯 TypeScript，零 React Native 运行时依赖：输入为分页引擎的纯数据
 * （`ReaderPage` / 归一化实测行 / 切片纵向几何 / 排版元数据），输出相对页区域的
 * 高亮矩形，供 `PagedReaderView` 以非侵入式覆盖层渲染。
 *
 * 坐标口径与 `535f831` 排版系统严格对齐：
 * - 横向：正文内容宽 `contentWidth` 从 `paddingHorizontal` 起算；
 *   首行缩进段落物理首行额外让出 `min(contentWidth * 0.5, 2 * fontSize)`；
 *   右对齐短署名按实测行宽(`line.width`)或字符权重估算右对齐；
 *   行内偏移按字符权重比例（ASCII / 半角 0.55，其余 1.0）线性映射；
 * - 纵向：切片顶部 `sliceLayout.top` + 行相对切片首行的偏移；
 *   高亮矩形在行高内做 1~3dp 柔和内缩。
 */
import type { ReaderPaperKey } from '../theme';
import type { MeasuredReaderLine, ReaderPage } from './reader-pagination';
import type { PagedSliceLayout } from './PagedReaderView';
import type { ParagraphTypographyMeta } from './reader-typography';

/** 正文左右页边距（与 `READER_BODY_PADDING_H` 保持一致，避免引入 RN 依赖）。 */
const DEFAULT_PADDING_HORIZONTAL = 22;
/** 非 ASCII / 非半角字符权重。 */
const WIDE_CHAR_WEIGHT = 1;
/** ASCII 与半角字符权重。 */
const HALF_WIDTH_CHAR_WEIGHT = 0.55;

/** 当前朗读句（相对原始段落文本的 UTF-16 区间）。 */
export interface TtsActiveHighlight {
  readonly paragraphIndex: number;
  readonly utf16Start: number;
  readonly utf16End: number;
}

/** 单个高亮矩形（相对页区域左上角）。 */
export interface TtsHighlightRect {
  readonly key: string;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** 分页朗读高亮几何入参。 */
export interface PagedTtsHighlightInput {
  readonly page: ReaderPage | null;
  readonly normalizedLines: readonly MeasuredReaderLine[];
  readonly sliceLayouts: readonly PagedSliceLayout[];
  readonly highlight: TtsActiveHighlight | null;
  readonly contentWidth: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly paddingHorizontal?: number;
  readonly indentedParagraphIndices: ReadonlySet<number>;
  readonly paragraphMetas: readonly ParagraphTypographyMeta[];
}

/** 三档护眼纸色对应的朗读句底色。 */
export function resolveTtsHighlightColor(paperKey: ReaderPaperKey): string {
  if (paperKey === 'night') {
    return 'rgba(169, 196, 183, 0.18)';
  }
  if (paperKey === 'warm') {
    return 'rgba(14, 59, 44, 0.10)';
  }
  return 'rgba(14, 59, 44, 0.11)';
}

function isHalfWidthCodePoint(codePoint: number): boolean {
  if (codePoint <= 0x7f) {
    return true;
  }
  // 半角片假名 / 半角符号区。
  return codePoint >= 0xff61 && codePoint <= 0xffdc;
}

/** 字符权重（ASCII / 半角 0.55，其余 1.0）。 */
function charWeight(text: string): number {
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    total += isHalfWidthCodePoint(cp) ? HALF_WIDTH_CHAR_WEIGHT : WIDE_CHAR_WEIGHT;
  }
  return total;
}

/** 以字符权重估算一行文本的物理宽度（未实测时的兜底）。 */
export function estimateLineWeight(text: string): number {
  return charWeight(text);
}

interface SliceLineLike {
  readonly charStart: number;
  readonly charEnd: number;
  readonly top: number;
  readonly height: number;
  readonly width: number;
}

/** 部分测量阶段尚无实测行时，按 `slice.text` 与 `contentWidth / fontSize` 估算兜底行。 */
function buildFallbackSliceLines(input: {
  readonly charStart: number;
  readonly charEnd: number;
  readonly text: string;
  readonly contentWidth: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly indented: boolean;
}): SliceLineLike[] {
  const { charStart, charEnd, text, contentWidth, fontSize, lineHeight, indented } = input;
  if (text.length === 0 || charEnd <= charStart) {
    return [];
  }
  const charsPerLine = Math.max(1, Math.floor(contentWidth / Math.max(1, fontSize)));
  const indentPx = indented ? Math.min(contentWidth * 0.5, 2 * fontSize) : 0;
  const lines: SliceLineLike[] = [];
  let cursor = 0;
  let top = 0;
  let lineIndex = 0;
  while (cursor < text.length) {
    const capacity =
      indented && lineIndex === 0 ? Math.max(1, charsPerLine - 2) : charsPerLine;
    const next = Math.min(text.length, cursor + capacity);
    const piece = text.slice(cursor, next);
    // 估算行宽与实测 `line.width` 同口径（含首行缩进宽度），下游 `line.width - indentPx` 不再双重扣减。
    const textWidth = Math.max(fontSize, charWeight(piece) * fontSize);
    const width =
      indented && lineIndex === 0
        ? Math.min(contentWidth, indentPx + textWidth)
        : Math.min(contentWidth, textWidth);
    lines.push({
      charStart: charStart + cursor,
      charEnd: charStart + next,
      top,
      height: lineHeight,
      width,
    });
    cursor = next;
    top += lineHeight;
    lineIndex += 1;
  }
  return lines;
}

/**
 * 计算当前分页页内朗读句的高亮矩形列表。
 *
 * 仅在 `page !== null && highlight !== null && highlight.utf16End > highlight.utf16Start` 时计算；
 * 命中切片尚无实测行时使用兜底估算行，确保高亮无空白、不闪断。
 */
export function computePagedTtsHighlightRects(
  input: PagedTtsHighlightInput,
): readonly TtsHighlightRect[] {
  const { page, highlight } = input;
  if (page === null || highlight === null) {
    return [];
  }
  if (
    !Number.isFinite(highlight.utf16Start) ||
    !Number.isFinite(highlight.utf16End) ||
    highlight.utf16End <= highlight.utf16Start
  ) {
    return [];
  }
  if (!Number.isFinite(input.contentWidth) || input.contentWidth <= 0) {
    return [];
  }
  const contentWidth = input.contentWidth;
  const fontSize =
    Number.isFinite(input.fontSize) && input.fontSize > 0 ? input.fontSize : 17;
  const lineHeight =
    Number.isFinite(input.lineHeight) && input.lineHeight > 0
      ? input.lineHeight
      : fontSize * 1.6;
  const paddingHorizontal =
    typeof input.paddingHorizontal === 'number' &&
    Number.isFinite(input.paddingHorizontal) &&
    input.paddingHorizontal >= 0
      ? input.paddingHorizontal
      : DEFAULT_PADDING_HORIZONTAL;
  const baseX = paddingHorizontal;
  const indentPx = Math.min(contentWidth * 0.5, 2 * fontSize);
  const minRectWidth = Math.min(fontSize, contentWidth);

  const rects: TtsHighlightRect[] = [];
  for (let sliceIndex = 0; sliceIndex < page.slices.length; sliceIndex += 1) {
    const slice = page.slices[sliceIndex];
    if (slice === undefined || slice.paragraphIndex !== highlight.paragraphIndex) {
      continue;
    }
    if (slice.charEnd <= highlight.utf16Start || slice.charStart >= highlight.utf16End) {
      continue;
    }
    const layout = input.sliceLayouts.find(
      (candidate) =>
        candidate.sliceIndex === sliceIndex &&
        candidate.paragraphIndex === slice.paragraphIndex,
    );
    if (layout === undefined) {
      continue;
    }
    const isIndentedParagraph = input.indentedParagraphIndices.has(slice.paragraphIndex);
    let sliceLines = input.normalizedLines
      .filter(
        (line) =>
          line.paragraphIndex === slice.paragraphIndex &&
          line.charEnd > slice.charStart &&
          line.charStart < slice.charEnd,
      )
      .sort((a, b) => a.charStart - b.charStart);
    if (sliceLines.length === 0) {
      const fallback = buildFallbackSliceLines({
        charStart: slice.charStart,
        charEnd: slice.charEnd,
        text: slice.text,
        contentWidth,
        fontSize,
        lineHeight,
        indented: slice.isParagraphStart && isIndentedParagraph,
      });
      sliceLines = fallback.map((line) => ({
        paragraphIndex: slice.paragraphIndex,
        charStart: line.charStart,
        charEnd: line.charEnd,
        top: line.top,
        bottom: line.top + line.height,
        height: line.height,
        width: line.width,
      }));
    }
    const firstLine = sliceLines[0];
    if (firstLine === undefined) {
      continue;
    }
    for (const line of sliceLines) {
      const lineHeightActual =
        Number.isFinite(line.height) && line.height > 0 ? line.height : lineHeight;
      const overlapStart = Math.max(highlight.utf16Start, line.charStart, slice.charStart);
      const overlapEnd = Math.min(highlight.utf16End, line.charEnd, slice.charEnd);
      if (overlapEnd <= overlapStart) {
        continue;
      }
      const lineRangeStart = Math.max(line.charStart, slice.charStart);
      const lineRangeEnd = Math.min(line.charEnd, slice.charEnd);
      const lineText = slice.text.slice(
        lineRangeStart - slice.charStart,
        lineRangeEnd - slice.charStart,
      );
      if (lineText.length === 0) {
        continue;
      }
      const relStart = Math.max(0, overlapStart - lineRangeStart);
      const relEnd = Math.min(lineText.length, overlapEnd - lineRangeStart);
      if (relEnd <= relStart) {
        continue;
      }

      const isIndentedFirstLine =
        slice.isParagraphStart && line.charStart === 0 && isIndentedParagraph;
      const isAlignRight = input.paragraphMetas[slice.paragraphIndex]?.alignRight === true;
      let lineStartX = baseX;
      let lineTextWidth: number;
      if (isIndentedFirstLine) {
        lineStartX = baseX + indentPx;
        lineTextWidth =
          line.width > indentPx
            ? Math.min(contentWidth - indentPx, line.width - indentPx)
            : Math.max(fontSize, contentWidth - indentPx);
      } else if (isAlignRight) {
        const measuredW =
          line.width > 0
            ? Math.min(contentWidth, line.width)
            : Math.min(contentWidth, charWeight(lineText) * fontSize);
        lineStartX = baseX + Math.max(0, contentWidth - measuredW);
        lineTextWidth = measuredW;
      } else {
        lineStartX = baseX;
        lineTextWidth = line.width > 0 ? Math.min(contentWidth, line.width) : contentWidth;
      }

      const totalWeight = charWeight(lineText);
      const beforeWeight = charWeight(lineText.slice(0, relStart));
      const activeWeight = charWeight(lineText.slice(relStart, relEnd));
      const ratioStart = totalWeight > 0 ? beforeWeight / totalWeight : 0;
      const ratioEnd = totalWeight > 0 ? (beforeWeight + activeWeight) / totalWeight : 1;
      let left = lineStartX + lineTextWidth * ratioStart;
      let right = lineStartX + lineTextWidth * ratioEnd;
      left = Math.max(baseX, Math.min(baseX + contentWidth, left));
      right = Math.max(baseX, Math.min(baseX + contentWidth, right));
      const rawWidth = Math.max(right - left, minRectWidth);
      const width = Math.min(contentWidth, rawWidth);
      const clampedLeft = Math.max(baseX, Math.min(left, baseX + contentWidth - width));

      const lineTop = layout.top + Math.max(0, line.top - firstLine.top);
      const verticalInset = Math.max(
        1,
        Math.min(3, Math.round((lineHeightActual - fontSize) * 0.25)),
      );
      const top = lineTop + verticalInset;
      const height = Math.max(
        Math.min(fontSize, lineHeightActual),
        lineHeightActual - verticalInset * 2,
      );

      rects.push({
        key: `${slice.paragraphIndex}:${sliceIndex}:${line.charStart}`,
        left: clampedLeft,
        top,
        width,
        height,
      });
    }
  }
  return rects;
}
