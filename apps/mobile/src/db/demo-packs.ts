/**
 * 内置示范书包清单（VAN-239）。
 *
 * Metro 支持 JSON 静态导入：内置书包直接编译进 bundle，冷启导入无需
 * 文件系统读取，断网也能秒级完成首启预置。
 *
 * 注意：这里不把 JSON 断言成 `BookPack`，而是以 `unknown` 交给
 * `upsertBookPack` 内部的 `parseAndNormalizeBookPack` 做严格校验——
 * 书包是外部输入，绝不能靠类型断言跳过运行时校验。
 */
import guanJianDuiHuaPack from '../../assets/demo-books/guan-jian-dui-hua.glint.json';

/**
 * 当前示范书包种子版本（内容升级时递增，触发幂等重导入与旧书清理）。
 *
 * `v1`：旧 3 本示范书（山月记 / 背影三文 / 主动阅读）。
 * `v2`：新增第 4 本《关键对话（原书第2版）》（`book-10-guan-jian-dui-hua`）。
 * `v3`：下线旧 3 本示范书，仅保留《关键对话》；老设备冷启时自动清理旧 3 本 `demo_pack`。
 */
export const DEMO_BOOK_SEED_VERSION = 'v3';

/** 内置示范书包（原始 JSON，待 `parseAndNormalizeBookPack` 校验）。 */
export const DEMO_BOOK_PACKS: readonly unknown[] = [guanJianDuiHuaPack];

/** 当前内置示范书包的 `packId` 白名单（诊断与测试断言用）。 */
export const DEMO_BOOK_PACK_IDS = ['book-10-guan-jian-dui-hua'] as const;

/** 已下线的旧示范书 `packId` 清单（老设备升级到 `v3` 时仅清理 `source_type = 'demo_pack'` 的行）。 */
export const RETIRED_DEMO_BOOK_PACK_IDS = [
  'demo-shan-yue-ji',
  'demo-bei-ying',
  'demo-active-reading',
] as const;
