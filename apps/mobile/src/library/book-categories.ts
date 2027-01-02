/**
 * 书房中文分类筛选真源（VAN-439 / M6-FINAL-2）。
 *
 * 约束：
 * - 纯前端静态表 + 纯函数：零 JSON 解析、零原生依赖、零数据库迁移；
 * - 30 本真书（21 内置 + 9 云端）按字面 `packId` 精确映射，
 *   未知 / 空 `packId` 一律归入「个人导入」；
 * - 分类顺序与两字短标签为全站唯一真源：筛选胶囊、海报架短文案、详单小签共用。
 */

/** 书房分类键（不含「全部」）。 */
export type BookCategoryKey =
  | 'communication'
  | 'psychology'
  | 'influence'
  | 'thinking'
  | 'society'
  | 'philosophy'
  | 'custom';

/** 书房分类筛选键：在分类键之外多一个「全部」。 */
export type BookCategoryFilterKey = 'all' | BookCategoryKey;

/** 单个分类的描述：完整中文名 + 严格两字的短标签。 */
export interface BookCategoryDescriptor {
  readonly key: BookCategoryKey;
  readonly label: string;
  readonly shortLabel: string;
}

/** 「个人导入」兜底分类（非书库 `packId` 一律归入）。 */
const CUSTOM_CATEGORY: BookCategoryDescriptor = { key: 'custom', label: '个人导入', shortLabel: '导入' };

/** 分类顺序真源：按固定顺序冻结，筛选胶囊按此顺序展示。 */
export const BOOK_CATEGORIES: readonly BookCategoryDescriptor[] = Object.freeze([
  { key: 'communication', label: '沟通谈判', shortLabel: '沟通' },
  { key: 'psychology', label: '心理学', shortLabel: '心理' },
  { key: 'influence', label: '说服影响', shortLabel: '说服' },
  { key: 'thinking', label: '思维效率', shortLabel: '思维' },
  { key: 'society', label: '职场社会', shortLabel: '职场' },
  { key: 'philosophy', label: '哲学战略', shortLabel: '战略' },
  CUSTOM_CATEGORY,
]);

/** 9 本云端书包的 `packId`（book-22..book-30），供单测做全量覆盖校验。 */
export const CLOUD_BOOK_PACK_IDS = [
  'book-22-zhong-guo-she-hui-ge-jie-ji',
  'book-23-fan-dui-ben-ben-zhu-yi',
  'book-24-shi-jian-lun',
  'book-25-tong-yi-zhan-xian-ce-lue',
  'book-26-mao-dun-lun',
  'book-27-lun-chi-jiu-zhan',
  'book-28-bie-rang-hou-zi-tiao-hui-bei-shang',
  'book-29-xue-hui-shuo-bu',
  'book-30-jie-xian',
] as const;

/** 30 本真书字面 `packId` → 分类键（21 内置 + 9 云端）。 */
const PACK_CATEGORY_KEYS: ReadonlyMap<string, BookCategoryKey> = new Map<string, BookCategoryKey>([
  // 沟通谈判（内置 8 本 + 云端 2 本）
  ['book-10-guan-jian-dui-hua', 'communication'],
  ['book-13-zhang-kong-tan-hua', 'communication'],
  ['book-15-gao-nan-du-tan-hua', 'communication'],
  ['book-09-tan-pan-li', 'communication'],
  ['book-14-fei-bao-li-gou-tong', 'communication'],
  ['book-11-gou-tong-de-yi-shu', 'communication'],
  ['book-07-cai-kang-yong-shuo-hua', 'communication'],
  ['book-12-suo-wei-qing-shang-gao', 'communication'],
  ['book-29-xue-hui-shuo-bu', 'communication'],
  ['book-30-jie-xian', 'communication'],
  // 心理学（内置 4 本）
  ['book-17-xin-li-xue-yu-sheng-huo', 'psychology'],
  ['book-18-she-hui-xin-li-xue', 'psychology'],
  ['book-03-wu-he-zhi-zhong', 'psychology'],
  ['book-05-jiu-xing-ren-ge', 'psychology'],
  // 说服影响（内置 3 本）
  ['book-02-ying-xiang-li', 'influence'],
  ['book-16-21-tian-shuo-fu-li', 'influence'],
  ['book-01-ren-xing-de-ruo-dian', 'influence'],
  // 思维效率（内置 2 本 + 云端 1 本）
  ['book-04-si-kao-kuai-yu-man', 'thinking'],
  ['book-06-gao-xiao-neng-qi-xi-guan', 'thinking'],
  ['book-28-bie-rang-hou-zi-tiao-hui-bei-shang', 'thinking'],
  // 职场社会（内置 4 本）
  ['book-08-heng-xiang-ling-dao-li', 'society'],
  ['book-19-quan-li', 'society'],
  ['book-20-ping-tai-ge-ming', 'society'],
  ['book-21-xiang-tu-zhong-guo', 'society'],
  // 哲学战略（云端 6 本）
  ['book-22-zhong-guo-she-hui-ge-jie-ji', 'philosophy'],
  ['book-23-fan-dui-ben-ben-zhu-yi', 'philosophy'],
  ['book-24-shi-jian-lun', 'philosophy'],
  ['book-25-tong-yi-zhan-xian-ce-lue', 'philosophy'],
  ['book-26-mao-dun-lun', 'philosophy'],
  ['book-27-lun-chi-jiu-zhan', 'philosophy'],
]);

/** 按分类键取描述；键异常时兜底「个人导入」。 */
function categoryDescriptorOf(key: BookCategoryKey): BookCategoryDescriptor {
  if (key === 'custom') {
    return CUSTOM_CATEGORY;
  }
  const found = BOOK_CATEGORIES.find((category) => category.key === key);
  return found ?? CUSTOM_CATEGORY;
}

/** 解析单本书的分类：`packId` 非空且命中字面映射表，否则一律归入「个人导入」。 */
export function resolveBookCategory(packId: string | null | undefined): BookCategoryDescriptor {
  if (typeof packId !== 'string') {
    return CUSTOM_CATEGORY;
  }
  const trimmed = packId.trim();
  if (trimmed.length === 0) {
    return CUSTOM_CATEGORY;
  }
  const key = PACK_CATEGORY_KEYS.get(trimmed);
  return key === undefined ? CUSTOM_CATEGORY : categoryDescriptorOf(key);
}

/** 顶部可点击的分类筛选胶囊选项。 */
export interface BookCategoryFilterOption {
  readonly key: BookCategoryFilterKey;
  readonly label: string;
  readonly shortLabel: string;
  readonly count: number;
}

/**
 * 由当前本地藏书动态生成可用分类筛选项：
 * - 空书库返回空数组（不渲染筛选条）；
 * - 首项固定为「全部」，随后按 `BOOK_CATEGORIES` 顺序只保留 count >= 1 的分类。
 */
export function buildAvailableCategoryFilters(
  books: readonly { readonly packId?: string | null }[],
): readonly BookCategoryFilterOption[] {
  if (books.length === 0) {
    return [];
  }
  const counts = new Map<BookCategoryKey, number>();
  for (const book of books) {
    const key = resolveBookCategory(book.packId).key;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const options: BookCategoryFilterOption[] = [
    { key: 'all', label: '全部', shortLabel: '全部', count: books.length },
  ];
  for (const category of BOOK_CATEGORIES) {
    const count = counts.get(category.key) ?? 0;
    if (count >= 1) {
      options.push({
        key: category.key,
        label: category.label,
        shortLabel: category.shortLabel,
        count,
      });
    }
  }
  return options;
}

/**
 * 按分类过滤藏书：
 * - `category === 'all'` 原样返回输入引用 `books`（避免无谓的新数组引用）；
 * - 否则只保留解析后的分类键与目标一致的条目。
 */
export function filterBooksByCategory<T extends { readonly packId?: string | null }>(
  books: readonly T[],
  category: BookCategoryFilterKey,
): readonly T[] {
  if (category === 'all') {
    return books;
  }
  return books.filter((book) => resolveBookCategory(book.packId).key === category);
}
