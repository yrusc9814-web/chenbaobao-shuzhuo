/**
 * VAN-430：分页朗读逐句高亮几何单测。
 */
import { describe, expect, it } from 'vitest';

/* eslint-disable glint/no-serif-font-import -- 单测需要直接读取原始色值做 WCAG 对比度计算，不加载 RN 组件 */
import { darkColors, readerPaperThemes } from '../../theme/tokens';
/* eslint-enable glint/no-serif-font-import */

import type { MeasuredReaderLine, ReaderPage } from '../reader-pagination';
import type { PagedSliceLayout } from '../PagedReaderView';
import type { ParagraphTypographyMeta } from '../reader-typography';
import {
  computePagedTtsHighlightRects,
  resolveTtsHighlightColor,
} from '../tts-highlight-geometry';

const FONT_SIZE = 17;
const LINE_HEIGHT = 30;
const CONTENT_WIDTH = 170;
const PADDING = 22;

function bodyMeta(index: number): ParagraphTypographyMeta {
  return {
    index,
    role: 'body',
    hidden: false,
    canIndent: true,
    alignRight: false,
    secondaryInk: false,
  };
}

/** 按段落下标铺满元数据数组（`paragraphMetas[paragraphIndex]` 精确取值）。 */
function metasWith(
  targetIndex: number,
  meta: ParagraphTypographyMeta = bodyMeta(targetIndex),
): ParagraphTypographyMeta[] {
  const list: ParagraphTypographyMeta[] = [];
  for (let index = 0; index <= targetIndex; index += 1) {
    list.push(index === targetIndex ? meta : bodyMeta(index));
  }
  return list;
}

function attributionMeta(index: number): ParagraphTypographyMeta {
  return {
    index,
    role: 'quote_attribution',
    hidden: false,
    canIndent: false,
    alignRight: true,
    secondaryInk: true,
  };
}

function makePage(paragraphIndex: number, text: string, isParagraphStart = true): ReaderPage {
  return {
    pageIndex: 0,
    hasHeader: false,
    slices: [
      {
        paragraphIndex,
        charStart: 0,
        charEnd: text.length,
        text,
        isParagraphStart,
        isParagraphEnd: true,
        isLastInChapter: true,
      },
    ],
  };
}

function makeLine(
  paragraphIndex: number,
  charStart: number,
  charEnd: number,
  top: number,
  width: number,
): MeasuredReaderLine {
  return {
    paragraphIndex,
    charStart,
    charEnd,
    top,
    bottom: top + LINE_HEIGHT,
    height: LINE_HEIGHT,
    width,
  };
}

describe('resolveTtsHighlightColor：三档纸色底色', () => {
  it('white / warm / night 各返回柔和半透明底色，夜读使用浅灰绿', () => {
    expect(resolveTtsHighlightColor('white')).toBe('rgba(14, 59, 44, 0.11)');
    expect(resolveTtsHighlightColor('warm')).toBe('rgba(14, 59, 44, 0.10)');
    expect(resolveTtsHighlightColor('night')).toBe('rgba(169, 196, 183, 0.18)');
  });
});

describe('WCAG 2.1 AA 对比度（朗读高亮叠底 + 暖纸错误文字）', () => {
  type Rgb = readonly [number, number, number];

  function hexToRgb(hex: string): Rgb {
    const normalized = hex.replace('#', '');
    const value = Number.parseInt(normalized, 16);
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
  }

  function linearizeChannel(channel: number): number {
    const unit = channel / 255;
    return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  }

  function relativeLuminance(rgb: Rgb): number {
    return (
      0.2126 * linearizeChannel(rgb[0]) +
      0.7152 * linearizeChannel(rgb[1]) +
      0.0722 * linearizeChannel(rgb[2])
    );
  }

  /** 把 rgba 半透明底色按 alpha 叠在纸底上（与原生渲染一致的 sRGB 空间线性混合）。 */
  function compositeOverPaper(paperHex: string, rgba: string): Rgb {
    const match = /rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/.exec(rgba);
    if (match === null) {
      throw new Error(`无法解析底色：${rgba}`);
    }
    const alpha = Number(match[4]);
    const paper = hexToRgb(paperHex);
    const mixed: Rgb = [
      Math.round(Number(match[1]) * alpha + paper[0] * (1 - alpha)),
      Math.round(Number(match[2]) * alpha + paper[1] * (1 - alpha)),
      Math.round(Number(match[3]) * alpha + paper[2] * (1 - alpha)),
    ];
    return mixed;
  }

  function contrastRatio(foreground: Rgb, background: Rgb): number {
    const fgL = relativeLuminance(foreground);
    const bgL = relativeLuminance(background);
    const lighter = Math.max(fgL, bgL);
    const darker = Math.min(fgL, bgL);
    return (lighter + 0.05) / (darker + 0.05);
  }

  it('三档纸色下 ink / ink2 叠在朗读高亮底色上均 >= 4.5:1', () => {
    for (const paperKey of ['white', 'warm', 'night'] as const) {
      const theme = readerPaperThemes[paperKey];
      const highlighted = compositeOverPaper(theme.paper, resolveTtsHighlightColor(paperKey));
      expect(contrastRatio(hexToRgb(theme.ink), highlighted)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hexToRgb(theme.ink2), highlighted)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('暖纸 / 白纸错误文字 evidenceInk、夜读 darkColors.warning 在对应纸底上均 >= 4.5:1', () => {
    for (const paperKey of ['white', 'warm', 'night'] as const) {
      const theme = readerPaperThemes[paperKey];
      const warningColor = paperKey === 'night' ? darkColors.warning : theme.evidenceInk;
      expect(contrastRatio(hexToRgb(warningColor), hexToRgb(theme.paper))).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  it('未开播定时按钮降权文字 ink2 叠在三档纸底上均 >= 4.5:1', () => {
    for (const paperKey of ['white', 'warm', 'night'] as const) {
      const theme = readerPaperThemes[paperKey];
      expect(contrastRatio(hexToRgb(theme.ink2), hexToRgb(theme.paper))).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });
});

describe('computePagedTtsHighlightRects：普通行', () => {
  it('按字符权重比例（ASCII 0.55）映射行内区间，纵向做 1~3dp 柔和内缩', () => {
    const page = makePage(2, '0123456789');
    const lines = [makeLine(2, 0, 10, 0, CONTENT_WIDTH)];
    const layouts: PagedSliceLayout[] = [
      { paragraphIndex: 2, sliceIndex: 0, top: 40, bottom: 70, height: LINE_HEIGHT },
    ];
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: lines,
      sliceLayouts: layouts,
      highlight: { paragraphIndex: 2, utf16Start: 2, utf16End: 4 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set(),
      paragraphMetas: [bodyMeta(0), bodyMeta(1), bodyMeta(2)],
    });
    expect(rects).toHaveLength(1);
    const rect = rects[0]!;
    expect(rect.left).toBeCloseTo(PADDING + CONTENT_WIDTH * 0.2, 5);
    expect(rect.width).toBeCloseTo(CONTENT_WIDTH * 0.2, 5);
    expect(rect.top).toBe(40 + 3);
    expect(rect.height).toBe(24);
    expect(rect.key).toBe('2:0:0');
  });

  it('缺省 paddingHorizontal 使用 READER_BODY_PADDING_H（22）', () => {
    const page = makePage(1, '一二三四');
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: [makeLine(1, 0, 4, 0, CONTENT_WIDTH)],
      sliceLayouts: [{ paragraphIndex: 1, sliceIndex: 0, top: 0, bottom: 30, height: 30 }],
      highlight: { paragraphIndex: 1, utf16Start: 0, utf16End: 1 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set(),
      paragraphMetas: metasWith(1),
    });
    expect(rects).toHaveLength(1);
    expect(rects[0]!.left).toBeCloseTo(PADDING, 5);
    expect(rects[0]!.width).toBeCloseTo(CONTENT_WIDTH / 4, 5);
  });
});

describe('computePagedTtsHighlightRects：首行缩进', () => {
  it('物理首行按 2 * fontSize（封顶 contentWidth * 0.5）让出前导空白', () => {
    const text = '一二三四五六七八九十';
    const page = makePage(1, text, true);
    const lines = [makeLine(1, 0, 10, 0, CONTENT_WIDTH)];
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: lines,
      sliceLayouts: [{ paragraphIndex: 1, sliceIndex: 0, top: 0, bottom: 30, height: 30 }],
      highlight: { paragraphIndex: 1, utf16Start: 0, utf16End: 2 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set([1]),
      paragraphMetas: metasWith(1),
    });
    expect(rects).toHaveLength(1);
    const indentPx = Math.min(CONTENT_WIDTH * 0.5, 2 * FONT_SIZE);
    expect(rects[0]!.left).toBeCloseTo(PADDING + indentPx, 5);
    const lineTextWidth = Math.min(CONTENT_WIDTH - indentPx, CONTENT_WIDTH - indentPx);
    expect(rects[0]!.width).toBeCloseTo((lineTextWidth * 2) / 10, 5);
  });

  it('同一段未开启缩进时左缘回到正文起点', () => {
    const page = makePage(1, '一二三四', true);
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: [makeLine(1, 0, 4, 0, CONTENT_WIDTH)],
      sliceLayouts: [{ paragraphIndex: 1, sliceIndex: 0, top: 0, bottom: 30, height: 30 }],
      highlight: { paragraphIndex: 1, utf16Start: 0, utf16End: 2 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set(),
      paragraphMetas: metasWith(1),
    });
    expect(rects[0]!.left).toBeCloseTo(PADDING, 5);
  });
});

describe('computePagedTtsHighlightRects：跨行句子', () => {
  it('跨行朗读句在每一行各生成一段矩形，纵向按行递进', () => {
    const page = makePage(0, '一二三四五六七八九十', true);
    const lines = [
      makeLine(0, 0, 5, 0, CONTENT_WIDTH),
      makeLine(0, 5, 10, LINE_HEIGHT, CONTENT_WIDTH),
    ];
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: lines,
      sliceLayouts: [{ paragraphIndex: 0, sliceIndex: 0, top: 0, bottom: 60, height: 60 }],
      highlight: { paragraphIndex: 0, utf16Start: 3, utf16End: 8 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set(),
      paragraphMetas: metasWith(0),
    });
    expect(rects).toHaveLength(2);
    expect(rects[0]!.left).toBeCloseTo(PADDING + CONTENT_WIDTH * 0.6, 5);
    expect(rects[0]!.width).toBeCloseTo(CONTENT_WIDTH * 0.4, 5);
    expect(rects[0]!.top).toBe(3);
    expect(rects[1]!.left).toBeCloseTo(PADDING, 5);
    expect(rects[1]!.width).toBeCloseTo(CONTENT_WIDTH * 0.6, 5);
    expect(rects[1]!.top).toBe(LINE_HEIGHT + 3);
    expect(rects[0]!.key).not.toBe(rects[1]!.key);
  });
});

describe('computePagedTtsHighlightRects：右对齐短署名', () => {
  it('按实测行宽右对齐，高亮矩形落在 right 侧', () => {
    const page = makePage(3, '——作者');
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: [makeLine(3, 0, 4, 0, 60)],
      sliceLayouts: [{ paragraphIndex: 3, sliceIndex: 0, top: 0, bottom: 30, height: 30 }],
      highlight: { paragraphIndex: 3, utf16Start: 0, utf16End: 4 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set(),
      paragraphMetas: metasWith(3, attributionMeta(3)),
    });
    expect(rects).toHaveLength(1);
    expect(rects[0]!.left).toBeCloseTo(PADDING + (CONTENT_WIDTH - 60), 5);
    expect(rects[0]!.width).toBeCloseTo(60, 5);
  });

  it('实测行宽缺失时按字符权重估算行宽并右对齐', () => {
    const page = makePage(3, '——作者');
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: [makeLine(3, 0, 4, 0, 0)],
      sliceLayouts: [{ paragraphIndex: 3, sliceIndex: 0, top: 0, bottom: 30, height: 30 }],
      highlight: { paragraphIndex: 3, utf16Start: 0, utf16End: 4 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set(),
      paragraphMetas: metasWith(3, attributionMeta(3)),
    });
    expect(rects).toHaveLength(1);
    const expectedWidth = Math.min(CONTENT_WIDTH, 4 * FONT_SIZE);
    expect(rects[0]!.left).toBeCloseTo(PADDING + (CONTENT_WIDTH - expectedWidth), 5);
    expect(rects[0]!.width).toBeCloseTo(expectedWidth, 5);
  });
});

describe('computePagedTtsHighlightRects：部分测量缺失行兜底', () => {
  it('切片尚无实测行时按 contentWidth / fontSize 估算行并定位到目标行', () => {
    const text = '字'.repeat(40);
    const page = makePage(4, text, true);
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: [],
      sliceLayouts: [{ paragraphIndex: 4, sliceIndex: 0, top: 0, bottom: 120, height: 120 }],
      highlight: { paragraphIndex: 4, utf16Start: 15, utf16End: 18 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set(),
      paragraphMetas: metasWith(4),
    });
    expect(rects).toHaveLength(1);
    const rect = rects[0]!;
    expect(rect.top).toBe(LINE_HEIGHT + 3);
    expect(rect.left).toBeCloseTo(PADDING + CONTENT_WIDTH * 0.5, 5);
    expect(rect.width).toBeCloseTo(CONTENT_WIDTH * 0.3, 5);
  });

  it('兜底估算同样遵守首行缩进（首行容量少 2 字）', () => {
    const text = '字'.repeat(20);
    const page = makePage(4, text, true);
    const rects = computePagedTtsHighlightRects({
      page,
      normalizedLines: [],
      sliceLayouts: [{ paragraphIndex: 4, sliceIndex: 0, top: 0, bottom: 90, height: 90 }],
      highlight: { paragraphIndex: 4, utf16Start: 0, utf16End: 2 },
      contentWidth: CONTENT_WIDTH,
      fontSize: FONT_SIZE,
      lineHeight: LINE_HEIGHT,
      indentedParagraphIndices: new Set([4]),
      paragraphMetas: metasWith(4),
    });
    expect(rects).toHaveLength(1);
    const indentPx = Math.min(CONTENT_WIDTH * 0.5, 2 * FONT_SIZE);
    expect(rects[0]!.left).toBeCloseTo(PADDING + indentPx, 5);
    // 首行容量 8 字，估算行宽与实测同口径含缩进：min(170, 34 + 8 * 17) = 170；
    // 下游 line.width - indentPx 不再双重扣减：文本宽 136，前 2 字占 2 / 8。
    const lineWidth = Math.min(CONTENT_WIDTH, indentPx + 8 * FONT_SIZE);
    const lineTextWidth = Math.min(CONTENT_WIDTH - indentPx, lineWidth - indentPx);
    expect(rects[0]!.width).toBeCloseTo((lineTextWidth * 2) / 8, 5);
    expect(rects[0]!.width).toBeCloseTo(2 * FONT_SIZE, 5);
  });
});

describe('computePagedTtsHighlightRects：越界与空参数安全返回', () => {
  const baseInput = {
    normalizedLines: [] as readonly MeasuredReaderLine[],
    sliceLayouts: [] as readonly PagedSliceLayout[],
    highlight: { paragraphIndex: 0, utf16Start: 0, utf16End: 2 },
    contentWidth: CONTENT_WIDTH,
    fontSize: FONT_SIZE,
    lineHeight: LINE_HEIGHT,
    indentedParagraphIndices: new Set<number>(),
    paragraphMetas: [] as readonly ParagraphTypographyMeta[],
  };

  it('page / highlight 为 null 返回空数组', () => {
    expect(computePagedTtsHighlightRects({ ...baseInput, page: null })).toEqual([]);
    expect(
      computePagedTtsHighlightRects({
        ...baseInput,
        page: makePage(0, '一二三四'),
        highlight: null,
      }),
    ).toEqual([]);
  });

  it('空区间 / 非法区间 / 非法 contentWidth 返回空数组', () => {
    const page = makePage(0, '一二三四');
    expect(
      computePagedTtsHighlightRects({
        ...baseInput,
        page,
        highlight: { paragraphIndex: 0, utf16Start: 2, utf16End: 2 },
      }),
    ).toEqual([]);
    expect(
      computePagedTtsHighlightRects({
        ...baseInput,
        page,
        highlight: { paragraphIndex: 0, utf16Start: Number.NaN, utf16End: 2 },
      }),
    ).toEqual([]);
    expect(
      computePagedTtsHighlightRects({
        ...baseInput,
        page,
        contentWidth: 0,
      }),
    ).toEqual([]);
  });

  it('段落不在当页 / 缺少切片布局 / 无交集行时安全返回空数组', () => {
    const page = makePage(0, '一二三四');
    expect(
      computePagedTtsHighlightRects({
        ...baseInput,
        page,
        highlight: { paragraphIndex: 9, utf16Start: 0, utf16End: 2 },
      }),
    ).toEqual([]);
    expect(computePagedTtsHighlightRects({ ...baseInput, page })).toEqual([]);
    expect(
      computePagedTtsHighlightRects({
        ...baseInput,
        page,
        sliceLayouts: [{ paragraphIndex: 0, sliceIndex: 0, top: 0, bottom: 30, height: 30 }],
        normalizedLines: [makeLine(0, 0, 2, 0, CONTENT_WIDTH)],
        highlight: { paragraphIndex: 0, utf16Start: 2, utf16End: 4 },
      }),
    ).toEqual([]);
  });
});
