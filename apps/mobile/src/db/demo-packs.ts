/**
 * 内置示范书包目录（VAN-239 / T-VAN-373）。
 *
 * V4 全库 21 本示范书采用静态字面量 `require` 的按需懒加载策略：
 * - 模块顶层绝不 import JSON、也不调用任何 `load()`，冷启首帧不再一次性
 *   解析全部约 12.27 MB 正文；
 * - 每个目录项的 `load` 内部只写完整静态路径字面量，满足 Metro 静态分析；
 * - `require` 返回的 JSON 模块由运行时缓存，重复读取同一本不会重复解析。
 *
 * 注意：这里不把 JSON 断言成 `BookPack`，而是以 `unknown` 交给
 * `upsertBookPack` 内部的 `parseAndNormalizeBookPack` 做严格校验——
 * 书包是外部输入，绝不能靠类型断言跳过运行时校验。
 */

/**
 * 当前示范书包种子版本（内容升级时递增，触发幂等重导入与旧书清理）。
 *
 * `v1`：旧 3 本示范书（山月记 / 背影三文 / 主动阅读）。
 * `v2`：新增第 4 本《关键对话（原书第2版）》（`book-10-guan-jian-dui-hua`）。
 * `v3`：下线旧 3 本示范书，仅保留《关键对话》；老设备冷启时自动清理旧 3 本 `demo_pack`。
 * `v4`：全库 21 本示范书按目录懒加载预置（Phase 2 逐本核验与入库）。
 */
export const DEMO_BOOK_SEED_VERSION = 'v4';

/** V4 全库示范书的 `packId` 联合类型（共 21 本）。 */
export type DemoBookPackId =
  | 'book-10-guan-jian-dui-hua'
  | 'book-13-zhang-kong-tan-hua'
  | 'book-15-gao-nan-du-tan-hua'
  | 'book-09-tan-pan-li'
  | 'book-08-heng-xiang-ling-dao-li'
  | 'book-12-suo-wei-qing-shang-gao'
  | 'book-07-cai-kang-yong-shuo-hua'
  | 'book-14-fei-bao-li-gou-tong'
  | 'book-16-21-tian-shuo-fu-li'
  | 'book-01-ren-xing-de-ruo-dian'
  | 'book-11-gou-tong-de-yi-shu'
  | 'book-19-quan-li'
  | 'book-02-ying-xiang-li'
  | 'book-04-si-kao-kuai-yu-man'
  | 'book-06-gao-xiao-neng-qi-xi-guan'
  | 'book-05-jiu-xing-ren-ge'
  | 'book-17-xin-li-xue-yu-sheng-huo'
  | 'book-18-she-hui-xin-li-xue'
  | 'book-03-wu-he-zhi-zhong'
  | 'book-20-ping-tai-ge-ming'
  | 'book-21-xiang-tu-zhong-guo';

/** 单个内置示范书包目录项。 */
export interface DemoBookCatalogEntry {
  readonly packId: DemoBookPackId;
  readonly expectedPackVersion: number;
  /** 按需懒加载单本原始 JSON（避免冷启首帧一次性解析 12.27 MB）。 */
  readonly load: () => unknown;
}

/** 主推示范书《关键对话》的 `packId`（目录第 0 本）。 */
export const PRIMARY_DEMO_BOOK_PACK_ID = 'book-10-guan-jian-dui-hua';

/**
 * V4 内置示范书包目录，严格按预置顺序 0..20 排列。
 *
 * 每个 `load` 内部只写完整静态路径字面量，满足 Metro 静态分析；
 * 顶层只登记函数，不触发任何 JSON 解析。
 */
export const DEMO_BOOK_CATALOG = [
  {
    packId: 'book-10-guan-jian-dui-hua',
    expectedPackVersion: 2,
    load: (): unknown => require('../../assets/demo-books/book-10-guan-jian-dui-hua.glint.json'),
  },
  {
    packId: 'book-13-zhang-kong-tan-hua',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-13-zhang-kong-tan-hua.glint.json'),
  },
  {
    packId: 'book-15-gao-nan-du-tan-hua',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-15-gao-nan-du-tan-hua.glint.json'),
  },
  {
    packId: 'book-09-tan-pan-li',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-09-tan-pan-li.glint.json'),
  },
  {
    packId: 'book-08-heng-xiang-ling-dao-li',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-08-heng-xiang-ling-dao-li.glint.json'),
  },
  {
    packId: 'book-12-suo-wei-qing-shang-gao',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-12-suo-wei-qing-shang-gao.glint.json'),
  },
  {
    packId: 'book-07-cai-kang-yong-shuo-hua',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-07-cai-kang-yong-shuo-hua.glint.json'),
  },
  {
    packId: 'book-14-fei-bao-li-gou-tong',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-14-fei-bao-li-gou-tong.glint.json'),
  },
  {
    packId: 'book-16-21-tian-shuo-fu-li',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-16-21-tian-shuo-fu-li.glint.json'),
  },
  {
    packId: 'book-01-ren-xing-de-ruo-dian',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-01-ren-xing-de-ruo-dian.glint.json'),
  },
  {
    packId: 'book-11-gou-tong-de-yi-shu',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-11-gou-tong-de-yi-shu.glint.json'),
  },
  {
    packId: 'book-19-quan-li',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-19-quan-li.glint.json'),
  },
  {
    packId: 'book-02-ying-xiang-li',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-02-ying-xiang-li.glint.json'),
  },
  {
    packId: 'book-04-si-kao-kuai-yu-man',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-04-si-kao-kuai-yu-man.glint.json'),
  },
  {
    packId: 'book-06-gao-xiao-neng-qi-xi-guan',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-06-gao-xiao-neng-qi-xi-guan.glint.json'),
  },
  {
    packId: 'book-05-jiu-xing-ren-ge',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-05-jiu-xing-ren-ge.glint.json'),
  },
  {
    packId: 'book-17-xin-li-xue-yu-sheng-huo',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-17-xin-li-xue-yu-sheng-huo.glint.json'),
  },
  {
    packId: 'book-18-she-hui-xin-li-xue',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-18-she-hui-xin-li-xue.glint.json'),
  },
  {
    packId: 'book-03-wu-he-zhi-zhong',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-03-wu-he-zhi-zhong.glint.json'),
  },
  {
    packId: 'book-20-ping-tai-ge-ming',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-20-ping-tai-ge-ming.glint.json'),
  },
  {
    packId: 'book-21-xiang-tu-zhong-guo',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-21-xiang-tu-zhong-guo.glint.json'),
  },
] as const satisfies readonly DemoBookCatalogEntry[];

/** 当前内置示范书包的 `packId` 白名单（严格按目录 0..20 顺序）。 */
export const DEMO_BOOK_PACK_IDS = [
  'book-10-guan-jian-dui-hua',
  'book-13-zhang-kong-tan-hua',
  'book-15-gao-nan-du-tan-hua',
  'book-09-tan-pan-li',
  'book-08-heng-xiang-ling-dao-li',
  'book-12-suo-wei-qing-shang-gao',
  'book-07-cai-kang-yong-shuo-hua',
  'book-14-fei-bao-li-gou-tong',
  'book-16-21-tian-shuo-fu-li',
  'book-01-ren-xing-de-ruo-dian',
  'book-11-gou-tong-de-yi-shu',
  'book-19-quan-li',
  'book-02-ying-xiang-li',
  'book-04-si-kao-kuai-yu-man',
  'book-06-gao-xiao-neng-qi-xi-guan',
  'book-05-jiu-xing-ren-ge',
  'book-17-xin-li-xue-yu-sheng-huo',
  'book-18-she-hui-xin-li-xue',
  'book-03-wu-he-zhi-zhong',
  'book-20-ping-tai-ge-ming',
  'book-21-xiang-tu-zhong-guo',
] as const satisfies readonly DemoBookPackId[];

/** 按 `packId` 懒加载单本原始 JSON；未知 `packId` 返回 null。 */
export function loadDemoBookPack(packId: string): unknown | null {
  const entry = DEMO_BOOK_CATALOG.find((item) => item.packId === packId);
  return entry === undefined ? null : entry.load();
}

/** 只加载目录第 0 本《关键对话》。 */
export function loadPrimaryDemoBookPack(): unknown {
  const primary = loadDemoBookPack(PRIMARY_DEMO_BOOK_PACK_ID);
  if (primary === null) {
    throw new Error(`未找到主推示范书包：${PRIMARY_DEMO_BOOK_PACK_ID}`);
  }
  return primary;
}

/** 按目录顺序 0..20 加载全部 21 本示范书。 */
export function loadAllDemoBookPacks(): readonly unknown[] {
  return DEMO_BOOK_CATALOG.map((entry) => entry.load());
}

/** 已下线的旧示范书 `packId` 清单（老设备升级到 `v3` 时仅清理 `source_type = 'demo_pack'` 的行）。 */
export const RETIRED_DEMO_BOOK_PACK_IDS = [
  'demo-shan-yue-ji',
  'demo-bei-ying',
  'demo-active-reading',
] as const;
