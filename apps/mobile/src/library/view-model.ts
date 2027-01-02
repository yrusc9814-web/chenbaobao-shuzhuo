/**
 * 书房 / 今日 / 详情三处的视图模型映射（VAN-240）。
 *
 * 单一真源：`LibraryBookSummary` / `LibraryBookDetail` 来自 SQLite 聚合；
 * 本文件只做纯函数映射，把真实统计与节选交给既有 UI 组件，绝不引入假数据。
 */
import type {
  BookDetailChapter,
  BookDetailItem,
  BookDetailPack,
  ShelfMorphBook,
  VinylShelfBook,
} from '../components';
import { PRIMARY_DEMO_BOOK_PACK_ID } from '../db/demo-packs';
import type { LibraryBookDetail, LibraryBookSummary } from '../db/library-store';
import { isReadingLibraryBook } from '../db/today-store';
import {
  diffCloudPacksWithLibrary,
  formatCloudPackMeta,
  type CloudPackDiffItem,
  type CloudPackLocalBook,
  type CloudPackManifestEntry,
} from '../sync';
import { resolveBookCategory } from './book-categories';
import type { CloudPackViewItem } from './types';

/**
 * 详情页移除 / 删除成功后的 Toast 文案（B01 三路分流）：
 * - 纯本地永久删除 → 明确告知已永久删除；
 * - 内置书且实际被删行具备离线找回资格 → 告知已收起并可在书房底部找回；
 * - 其它（含已升级的高版本内置书）→ 如实告知已从本机移除，不承诺一键离线找回。
 */
export function buildBookRemovalToastMessage(input: {
  readonly mode: 'permanent' | 'remove_local';
  readonly packId: string | null;
  readonly canRestoreBuiltinOffline: boolean;
}): string {
  if (input.mode === 'permanent') {
    return '已永久删除这本书';
  }
  if (input.canRestoreBuiltinOffline && input.packId !== null) {
    return '已先收起这本书，随时可在书房底部找回';
  }
  return '已从本机移除这本书';
}

/** 顶部书架模式：有在读正文书走「最近在读」，否则走「推荐先读」。 */
export type RecentShelfMode = 'reading' | 'recommended';

/** 顶部书架选区。 */
export interface RecentShelfSelection {
  readonly mode: RecentShelfMode;
  readonly title: '最近在读' | '推荐先读';
  readonly books: readonly LibraryBookSummary[];
}

/**
 * 顶部 3D 书架去重选区：
 * - 有正文且正在读（进度 0..1 之间）的书存在时，原顺序返回全部在读书；
 * - 否则从有正文的藏书取最多 5 本；全无正文时兜底全部藏书；
 * - 若主推内置书《关键对话》在池中，始终置顶第 0 位，其余保持原顺序。
 */
export function selectRecentShelfBooks(
  books: readonly LibraryBookSummary[],
): RecentShelfSelection {
  const reading = books.filter(isReadingLibraryBook);
  if (reading.length > 0) {
    return { mode: 'reading', title: '最近在读', books: reading };
  }
  const readable = books.filter((book) => book.chapterCount > 0);
  const pool = readable.length > 0 ? readable : books;
  const primaryIndex = pool.findIndex((book) => book.packId === PRIMARY_DEMO_BOOK_PACK_ID);
  if (primaryIndex >= 0) {
    const primary = pool[primaryIndex];
    if (primary !== undefined) {
      const rest = pool.filter((_, index) => index !== primaryIndex).slice(0, 4);
      return { mode: 'recommended', title: '推荐先读', books: [primary, ...rest] };
    }
  }
  return { mode: 'recommended', title: '推荐先读', books: pool.slice(0, 5) };
}

/**
 * 按书名或作者实时过滤藏书：
 * - 去首尾空白且大小写不敏感；
 * - 空白查询原样返回输入引用 `books`，避免无谓的新数组引用。
 */
export function filterLibraryBooks<
  T extends { readonly title: string; readonly author?: string | null },
>(books: readonly T[], query: string): readonly T[] {
  const trimmed = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (trimmed.length === 0) {
    return books;
  }
  return books.filter((book) => {
    if (book.title.toLowerCase().includes(trimmed)) {
      return true;
    }
    return typeof book.author === 'string' && book.author.toLowerCase().includes(trimmed);
  });
}

/** 阅读进度百分比（0..100）：未达 100% 完读（`progress < 1`）绝不四舍五入为 100。 */
export function formatReadingProgressPercent(progress: number): number {
  if (!Number.isFinite(progress) || progress <= 0) {
    return 0;
  }
  if (progress >= 1) {
    return 100;
  }
  return Math.min(99, Math.round(progress * 100));
}

/** 生成一句话状态：纯题包看掌握题，有正文看阅读进度。 */
function captionFor(book: LibraryBookSummary): string {
  const percent = formatReadingProgressPercent(book.progress);
  if (book.chapterCount === 0 && book.questionCount > 0) {
    return `${book.masteredQuestionCount} / ${book.questionCount} 题已掌握`;
  }
  if (book.progress >= 1) {
    return '已读完';
  }
  if (percent <= 0) {
    return `共 ${book.chapterCount} 章 · 尚未开读`;
  }
  return `读了 ${percent}%`;
}

/** 简介句末标点（含换行）：用于从长摘要切出第一句。 */
const SUMMARY_SENTENCE_SPLIT = /[。！？!?；;\r\n]+/;
/** 精炼简介的最大码点数。 */
const CONCISE_INTRO_MAX_CHARS = 48;

/**
 * 精炼简介（1–2 句）：
 * 1. 优先一句话定位 `subtitle`（21 内置 + 9 云端均已有 15–34 字）；
 * 2. 无 `subtitle` 时取 `summary` 首句，超 48 码点截断为前 47 字 + `…`；
 * 3. 两者皆空时回落统计文案（纯题包看题量，有正文看章 / 段 / 题量）。
 */
export function resolveConciseBookIntro(book: {
  readonly subtitle?: string | null;
  readonly summary?: string | null;
  readonly chapterCount: number;
  readonly paragraphCount: number;
  readonly questionCount: number;
}): string {
  if (typeof book.subtitle === 'string' && book.subtitle.trim().length > 0) {
    return book.subtitle.trim();
  }
  if (typeof book.summary === 'string' && book.summary.trim().length > 0) {
    const trimmedSummary = book.summary.trim();
    const firstNonEmpty = trimmedSummary
      .split(SUMMARY_SENTENCE_SPLIT)
      .map((part) => part.trim())
      .find((part) => part.length > 0);
    const sentence = firstNonEmpty ?? trimmedSummary;
    const chars = Array.from(sentence);
    return chars.length > CONCISE_INTRO_MAX_CHARS
      ? `${chars.slice(0, CONCISE_INTRO_MAX_CHARS - 1).join('')}…`
      : sentence;
  }
  if (book.chapterCount === 0) {
    return book.questionCount > 0
      ? `纯题包 · ${book.questionCount} 道练习题`
      : '本地藏书 · 暂无正文';
  }
  const parts = [`${book.chapterCount} 章`, `${book.paragraphCount} 段`];
  if (book.questionCount > 0) {
    parts.push(`${book.questionCount} 道题`);
  }
  return parts.join(' · ');
}

/** 汇总 → 详情页基础数据（章节与题包由 `withBookDetail` 补齐）。 */
export function toBookDetailItem(book: LibraryBookSummary): BookDetailItem {
  const category = resolveBookCategory(book.packId);
  const intro = resolveConciseBookIntro(book);
  const trimmedSummary = typeof book.summary === 'string' ? book.summary.trim() : '';
  const fullSummary =
    trimmedSummary.length > 0 && trimmedSummary !== intro ? trimmedSummary : undefined;
  return {
    bookId: book.id,
    title: book.title,
    author: book.author,
    progress: book.progress,
    caption: captionFor(book),
    intro,
    categoryLabel: category.label,
    ...(fullSummary === undefined ? {} : { fullSummary }),
    excerpt: book.excerpt,
    hue: book.hue,
    motif: book.motif,
    stats: {
      readChapterCount: book.readChapterCount,
      chapterCount: book.chapterCount,
      masteredQuestionCount: book.masteredQuestionCount,
      questionCount: book.questionCount,
      highlightCount: book.highlightCount,
    },
  };
}

/** 详情 → 完整详情数据（章节清单、题包绑定状态与真实统计）。 */
export function withBookDetail(detail: LibraryBookDetail): BookDetailItem {
  const chapters: BookDetailChapter[] = detail.chapters.map((chapter) => ({
    id: chapter.id,
    chapterIndex: chapter.chapterIndex,
    title: chapter.title,
    paragraphCount: chapter.paragraphCount,
    charCount: chapter.charCount,
  }));
  const pack: BookDetailPack | null =
    detail.pack === null
      ? null
      : {
          packId: detail.pack.packId,
          packVersion: detail.pack.packVersion,
          questionCount: detail.pack.questionCount,
          cardCount: detail.pack.cardCount,
        };
  return {
    ...toBookDetailItem(detail),
    chapters,
    pack,
  };
}

/** 汇总 → 3D 透视书架条目。 */
export function toVinylShelfBook(book: LibraryBookSummary): VinylShelfBook {
  return {
    bookId: book.id,
    title: book.title,
    author: book.author,
    progress: book.progress,
    intro: resolveConciseBookIntro(book),
    categoryLabel: resolveBookCategory(book.packId).label,
    hue: book.hue,
    motif: book.motif,
  };
}

/** 汇总 → 海报架 / 详单条目。 */
export function toShelfMorphBook(book: LibraryBookSummary): ShelfMorphBook {
  const percent = formatReadingProgressPercent(book.progress);
  const category = resolveBookCategory(book.packId);
  const short = category.shortLabel;
  // 四列海报架窄列专用文案：两字分类简称打头（`沟通 · 未读`），
  // 在 360dp 四列里不再被截断；单书详情 / 通栏详单的完整 `caption` 保持不变。
  let compactCaption = `${short} · ${percent}%`;
  if (book.chapterCount === 0 && book.questionCount > 0) {
    compactCaption = `${short} · ${book.masteredQuestionCount}/${book.questionCount}题`;
  } else if (book.progress >= 1) {
    compactCaption = `${short} · 已读`;
  } else if (percent <= 0) {
    compactCaption = `${short} · 未读`;
  }
  return {
    bookId: book.id,
    title: book.title,
    author: book.author,
    progress: book.progress,
    caption: captionFor(book),
    compactCaption,
    categoryLabel: category.label,
    intro: resolveConciseBookIntro(book),
    hue: book.hue,
    motif: book.motif,
  };
}

// ---------------------------------------------------------------------------
// 书院云端书包（T-M4-B4）
// ---------------------------------------------------------------------------

/** 三态对应的操作按钮文案（`installed` 不提供重复下载入口）。 */
function cloudPackActionLabel(item: CloudPackDiffItem): string {
  if (item.status === 'not_installed') {
    return '下载';
  }
  if (item.status === 'update_available') {
    return `升级 v${item.entry.packVersion}`;
  }
  return `已装 v${item.entry.packVersion}`;
}

/**
 * diff 结果 → 渲染视图：只补 `metaLabel` / `actionLabel` 两段文案。
 *
 * 三态文案严格对应：`下载` / `升级 v2` / `已装 v2`，绝不把未装说成已装。
 */
export function toCloudPackViewItem(item: CloudPackDiffItem): CloudPackViewItem {
  return {
    entry: item.entry,
    status: item.status,
    localBookId: item.localBookId,
    localPackVersion: item.localPackVersion,
    versionTransitionLabel: item.versionTransitionLabel,
    metaLabel: formatCloudPackMeta(item.entry),
    actionLabel: cloudPackActionLabel(item),
  };
}

/**
 * 云端 manifest + 本地藏书 → 云端书包区块列表（保持 manifest 原顺序）。
 *
 * 本地 `packId` 为 null 的书（纯本地导入）不参与对比，由
 * `diffCloudPacksWithLibrary` 统一忽略。
 */
export function buildCloudPackViewItems(
  manifestPacks: readonly CloudPackManifestEntry[],
  localBooks: readonly CloudPackLocalBook[],
): CloudPackViewItem[] {
  return diffCloudPacksWithLibrary(manifestPacks, localBooks).map(toCloudPackViewItem);
}
