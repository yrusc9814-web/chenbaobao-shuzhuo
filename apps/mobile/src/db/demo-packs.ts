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
  /** 书名：与对应 `.glint.json` 的 `book.title` 静态一致（冷启零 JSON 解析）。 */
  readonly title: string;
  /** 作者：与对应 `.glint.json` 的 `book.author` 静态一致。 */
  readonly author: string;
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
    title: '关键对话：如何高效能沟通（原书第2版）',
    author: '科里·帕特森、约瑟夫·格雷尼、罗恩·麦克米兰、艾尔·史威茨勒',
    expectedPackVersion: 2,
    load: (): unknown => require('../../assets/demo-books/book-10-guan-jian-dui-hua.glint.json'),
  },
  {
    packId: 'book-13-zhang-kong-tan-hua',
    title: '掌控谈话',
    author: '克里斯·沃斯、塔尔·拉兹 著；赵坤 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-13-zhang-kong-tan-hua.glint.json'),
  },
  {
    packId: 'book-15-gao-nan-du-tan-hua',
    title: '高难度谈话',
    author: '道格拉斯·斯通、布鲁斯·佩顿、希拉·汉 著',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-15-gao-nan-du-tan-hua.glint.json'),
  },
  {
    packId: 'book-09-tan-pan-li',
    title: '谈判力',
    author: '罗杰·费希尔、威廉·尤里 著',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-09-tan-pan-li.glint.json'),
  },
  {
    packId: 'book-08-heng-xiang-ling-dao-li',
    title: '横向领导力',
    author: '罗杰·费希尔、艾伦·夏普 著；刘清山 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-08-heng-xiang-ling-dao-li.glint.json'),
  },
  {
    packId: 'book-12-suo-wei-qing-shang-gao',
    title: '所谓情商高，就是会说话',
    author: '[日] 佐佐木圭一 著；程亮 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-12-suo-wei-qing-shang-gao.glint.json'),
  },
  {
    packId: 'book-07-cai-kang-yong-shuo-hua',
    title: '蔡康永的说话之道',
    author: '蔡康永 著',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-07-cai-kang-yong-shuo-hua.glint.json'),
  },
  {
    packId: 'book-14-fei-bao-li-gou-tong',
    title: '非暴力沟通',
    author: '[美] 马歇尔·卢森堡 著；阮胤华 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-14-fei-bao-li-gou-tong.glint.json'),
  },
  {
    packId: 'book-16-21-tian-shuo-fu-li',
    title: '21天说服力养成',
    author: '[美] 诺瓦·戈尔茨坦、史蒂夫·马丁、罗伯特·西奥迪尼 著；郭胜阳 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-16-21-tian-shuo-fu-li.glint.json'),
  },
  {
    packId: 'book-01-ren-xing-de-ruo-dian',
    title: '人性的弱点',
    author: '[美] 戴尔·卡耐基 著；韩文桥 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-01-ren-xing-de-ruo-dian.glint.json'),
  },
  {
    packId: 'book-11-gou-tong-de-yi-shu',
    title: '沟通的艺术：看入人里，看出人外',
    author: '[美] 罗纳德·B·阿德勒、拉塞尔·F·普罗科特 著；黄素菲、李恩 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-11-gou-tong-de-yi-shu.glint.json'),
  },
  {
    packId: 'book-19-quan-li',
    title: '权力：为什么只为某些人所拥有',
    author: '[美] 杰弗瑞·菲佛 著；杨洋 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-19-quan-li.glint.json'),
  },
  {
    packId: 'book-02-ying-xiang-li',
    title: '影响力',
    author: '[美] 罗伯特·西奥迪尼',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-02-ying-xiang-li.glint.json'),
  },
  {
    packId: 'book-04-si-kao-kuai-yu-man',
    title: '思考，快与慢',
    author: '[美] 丹尼尔·卡尼曼 著；胡晓姣、李爱民、何梦莹 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-04-si-kao-kuai-yu-man.glint.json'),
  },
  {
    packId: 'book-06-gao-xiao-neng-qi-xi-guan',
    title: '高效能人士的七个习惯',
    author: '[美] 史蒂芬·柯维 著；高新勇、王亦兵、葛雪蕾 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-06-gao-xiao-neng-qi-xi-guan.glint.json'),
  },
  {
    packId: 'book-05-jiu-xing-ren-ge',
    title: '九型人格',
    author: '[美] 海伦·帕尔默 著；徐扬 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-05-jiu-xing-ren-ge.glint.json'),
  },
  {
    packId: 'book-17-xin-li-xue-yu-sheng-huo',
    title: '心理学与生活',
    author: '[美] 理查德·格里格 / 菲利普·津巴多',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-17-xin-li-xue-yu-sheng-huo.glint.json'),
  },
  {
    packId: 'book-18-she-hui-xin-li-xue',
    title: '社会心理学（第8版）',
    author: '[美] 戴维·迈尔斯',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-18-she-hui-xin-li-xue.glint.json'),
  },
  {
    packId: 'book-03-wu-he-zhi-zhong',
    title: '乌合之众：大众心理研究',
    author: '[法] 古斯塔夫·勒庞 著；冯克利 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-03-wu-he-zhi-zhong.glint.json'),
  },
  {
    packId: 'book-20-ping-tai-ge-ming',
    title: '平台革命：改变世界的商业模式',
    author: '[美] 杰奥夫雷·帕克 / 马歇尔·范·埃尔斯泰恩 / 桑基特·保罗·邱达利 著；志鹏 译',
    expectedPackVersion: 1,
    load: (): unknown => require('../../assets/demo-books/book-20-ping-tai-ge-ming.glint.json'),
  },
  {
    packId: 'book-21-xiang-tu-zhong-guo',
    title: '乡土中国',
    author: '费孝通',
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
