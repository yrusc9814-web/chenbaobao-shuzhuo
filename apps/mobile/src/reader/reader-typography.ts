/**
 * 阅读器排版精排纯函数（VAN-435 / M6-READER-TYPO）。
 *
 * 约定：
 * - 纯 TS，零 React Native 运行时依赖，Node / Vitest 可直接测试；
 * - 段落角色判定严格静态、确定性，不依赖任何异步批注或模型结果；
 * - 只有高置信结构（重复章名、章节标题、短署名、短列表项）会被降级排版，
 *   其余一律保持 `'body'`，避免把长编号正文或无标点短词误判成标题。
 */
import type { ReaderSpacingPreset } from '../db/app-meta';

/** 正文段首行缩进：两个全角空格（U+3000）。 */
export const READER_FIRST_LINE_INDENT = '\u3000\u3000';

/** 正文字号非法时的安全默认值（与既有默认正文字号一致）。 */
const FALLBACK_FONT_SIZE = 17;

/** 三档行距 / 段距配置（行高按字号 × lineHeightRatio 四舍五入）。 */
export const READER_SPACING_CONFIG: Record<
  ReaderSpacingPreset,
  {
    readonly key: ReaderSpacingPreset;
    readonly label: string;
    readonly lineHeightRatio: number;
    readonly paragraphGap: number;
  }
> = {
  compact: { key: 'compact', label: '紧凑', lineHeightRatio: 1.52, paragraphGap: 12 },
  standard: { key: 'standard', label: '标准', lineHeightRatio: 1.68, paragraphGap: 18 },
  relaxed: { key: 'relaxed', label: '宽松', lineHeightRatio: 1.88, paragraphGap: 24 },
};

/** 间距档位对应的行高与段距；非法档位回落 `'standard'`，非法字号回落默认字号。 */
export function resolveReaderSpacingMetrics(
  fontSize: number,
  preset: ReaderSpacingPreset,
): { readonly lineHeight: number; readonly paragraphGap: number; readonly lineHeightRatio: number } {
  const resolvedSize =
    Number.isFinite(fontSize) && fontSize > 0 ? fontSize : FALLBACK_FONT_SIZE;
  const table = READER_SPACING_CONFIG as Record<
    string,
    (typeof READER_SPACING_CONFIG)[ReaderSpacingPreset] | undefined
  >;
  const config = table[preset] ?? READER_SPACING_CONFIG.standard;
  return {
    lineHeight: Math.round(resolvedSize * config.lineHeightRatio),
    paragraphGap: config.paragraphGap,
    lineHeightRatio: config.lineHeightRatio,
  };
}

/** 段落排版角色（按判定优先级从高到低列出）。 */
export type ParagraphRole =
  | 'duplicate_chapter_title'
  | 'structural_heading'
  | 'list_item'
  | 'quote_attribution'
  | 'body';

/** 单段排版元数据（供渲染层决定隐藏、缩进、右对齐与次要墨色）。 */
export interface ParagraphTypographyMeta {
  readonly index: number;
  readonly role: ParagraphRole;
  readonly hidden: boolean;
  readonly canIndent: boolean;
  readonly alignRight: boolean;
  readonly secondaryInk: boolean;
}

/**
 * 章名去重归一化：删除全部空白（含全角空格 `\u3000`），统一全/半角冒号与常见中点字符。
 * 纯函数、确定性；不转换全角字母数字（避免过度归一化引入误判）。
 */
export function normalizeChapterTitleForDedup(text: string): string {
  return text
    .replace(/[\s\u3000]+/g, '')
    .replace(/：/g, ':')
    .replace(/[·・•‧･]/g, '·');
}

const CHAPTER_HEADING_RE =
  /^第[一二三四五六七八九十百零〇0-9]+[章节部分篇回卷](?:[\s\u3000·：:].{0,20})?$/;
const ORDERED_HEADING_RE = /^[一二三四五六七八九十]{1,3}、.{1,20}$/;
const SENTENCE_END_RE = /[。！？!?]/;
const QUOTE_ATTRIBUTION_RE = /^(?:——|—|--)\s*\S/;
const LIST_BULLET_RE = /^[•·\u25AA●○◆■□①-\u2473]/;
const LIST_NUMBER_RE = /^(?:\d+[、.．)）]|（\d+）|\(\d+\))\s*\S/;
const LEADING_WHITESPACE_RE = /^[\s\u3000]/;

/** 码点长度（正确处理 emoji / 代理对）。 */
function codePointLength(text: string): number {
  return [...text].length;
}

function isStructuralHeading(trimmed: string): boolean {
  if (trimmed.length === 0 || SENTENCE_END_RE.test(trimmed)) {
    return false;
  }
  return CHAPTER_HEADING_RE.test(trimmed) || ORDERED_HEADING_RE.test(trimmed);
}

function isQuoteAttribution(trimmed: string): boolean {
  if (trimmed.length === 0 || trimmed.includes('。')) {
    return false;
  }
  return QUOTE_ATTRIBUTION_RE.test(trimmed) && codePointLength(trimmed) <= 24;
}

function isListItem(trimmed: string): boolean {
  if (trimmed.length === 0 || codePointLength(trimmed) > 120) {
    return false;
  }
  return LIST_BULLET_RE.test(trimmed) || LIST_NUMBER_RE.test(trimmed);
}

function resolveParagraphRole(
  raw: string,
  index: number,
  normalizedChapterTitle: string,
  paragraphCount: number,
  evidenceParagraphIndex: number | null | undefined,
): ParagraphRole {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return 'body';
  }
  const normalizedRaw = normalizeChapterTitleForDedup(raw);
  if (
    index === 0 &&
    paragraphCount > 1 &&
    evidenceParagraphIndex !== 0 &&
    normalizedRaw.length > 0 &&
    normalizedRaw === normalizedChapterTitle
  ) {
    return 'duplicate_chapter_title';
  }
  if (isStructuralHeading(trimmed)) {
    return 'structural_heading';
  }
  if (isQuoteAttribution(trimmed)) {
    return 'quote_attribution';
  }
  if (isListItem(trimmed)) {
    return 'list_item';
  }
  return 'body';
}

/**
 * 逐段判定段落排版角色与展示元数据。
 *
 * 判定优先级：duplicate_chapter_title → structural_heading → quote_attribution → list_item → body。
 * - 单段章（`paragraphs.length === 1`）绝不隐藏；`evidenceParagraphIndex === 0` 时首段强制显示；
 * - 空段（`trim()` 为空）视为 `'body'` 且不可缩进；
 * - `canIndent` 仅在正文段且原始文本非空、首字符不是空白时为 true。
 */
export function classifyChapterParagraphs(
  chapterTitle: string,
  paragraphs: readonly string[],
  options?: { readonly evidenceParagraphIndex?: number | null },
): readonly ParagraphTypographyMeta[] {
  const normalizedChapterTitle = normalizeChapterTitleForDedup(chapterTitle);
  const evidenceParagraphIndex = options?.evidenceParagraphIndex ?? null;
  return paragraphs.map((raw, index) => {
    const role = resolveParagraphRole(
      raw,
      index,
      normalizedChapterTitle,
      paragraphs.length,
      evidenceParagraphIndex,
    );
    const hidden = role === 'duplicate_chapter_title';
    const canIndent =
      role === 'body' && raw.length > 0 && !LEADING_WHITESPACE_RE.test(raw);
    const isAttribution = role === 'quote_attribution';
    return {
      index,
      role,
      hidden,
      canIndent,
      alignRight: isAttribution,
      secondaryInk: isAttribution,
    };
  });
}

/** 是否给该段加段首缩进：需开启首行缩进、段落可缩进且未被隐藏。 */
export function shouldIndentParagraph(
  meta: ParagraphTypographyMeta,
  firstLineIndent: boolean,
): boolean {
  return firstLineIndent && meta.canIndent && !meta.hidden;
}

/** 拼出实际渲染文本：缩进开启时前置两个全角空格。 */
export function formatParagraphDisplayText(rawText: string, indent: boolean): string {
  return indent ? `${READER_FIRST_LINE_INDENT}${rawText}` : rawText;
}

/**
 * 按段落下标查找滚动列表槽位：
 * 返回首个 `item.index >= targetParagraphIndex` 的槽位数组下标；
 * 全部小于目标时回退最后一项下标；空列表返回 -1；
 * 非有限目标（NaN / ±Infinity）返回 -1，负值按 0 处理。
 */
export function findScrollSlotForParagraphIndex(
  items: readonly { readonly index: number }[],
  targetParagraphIndex: number,
): number {
  if (items.length === 0 || !Number.isFinite(targetParagraphIndex)) {
    return -1;
  }
  const target = Math.max(0, Math.floor(targetParagraphIndex));
  const slot = items.findIndex((item) => item.index >= target);
  return slot >= 0 ? slot : items.length - 1;
}
