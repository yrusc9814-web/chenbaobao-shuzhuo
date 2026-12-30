/**
 * 云书包纯函数与服务层单测（T-M4-B4）：diff 三态 / 字节格式化 / Toast 文案，
 * 以及 21 本内置书 + 9 本云端书库（book-22..30）协同入库端到端用例（VAN-405 / VAN-418）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { computeRawBytesSha256Hex } from '@glint/core';

import { bootstrapLocalDatabase, seedRemainingDemoBooks } from '../../db/bootstrap';
import { DEMO_BOOK_PACK_IDS } from '../../db/demo-packs';
import { getBookDetail, listLibraryBooks } from '../../db/library-store';
import { listPracticeScopeBooks } from '../../db/practice-store';
import { buildCloudPackViewItems } from '../../library/view-model';
import {
  bootstrapNewClub,
  createAdminInvite,
  joinClubWithInvite,
  uploadPackToClub,
} from '../club-session-service';
import {
  diffCloudPacksWithLibrary,
  downloadAndApplyCloudPack,
  fetchCloudPackManifest,
  formatByteSize,
  formatCloudPackMeta,
  describeCloudPackApplyToast,
  type CloudPackManifestEntry,
  type CloudPackLocalBook,
} from '../cloud-packs-service';
import {
  CLOUD_TEST_BOOTSTRAP_SECRET,
  CLOUD_TEST_SERVER_URL,
  createCloudTestEnv,
} from './cloud-test-harness';

/** 构造 manifest 条目（默认字段可覆盖）。 */
function makeEntry(overrides: Partial<CloudPackManifestEntry> = {}): CloudPackManifestEntry {
  return {
    packId: 'pack-a',
    packVersion: 2,
    title: '提问的艺术',
    author: '测试作者',
    kind: 'methodology',
    subtitle: null,
    summary: null,
    cover: {},
    questionCount: 12,
    chapterCount: 3,
    cardCount: 4,
    sizeBytes: 2048,
    sha256: 'ab'.repeat(32),
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeLocalBook(overrides: Partial<CloudPackLocalBook> = {}): CloudPackLocalBook {
  return {
    id: 'book-1',
    packId: 'pack-a',
    packVersion: 1,
    ...overrides,
  };
}

describe('diffCloudPacksWithLibrary', () => {
  it('无本地匹配 → not_installed', () => {
    const items = diffCloudPacksWithLibrary([makeEntry()], []);
    expect(items).toHaveLength(1);
    expect(items[0]?.status).toBe('not_installed');
    expect(items[0]?.localBookId).toBeNull();
    expect(items[0]?.localPackVersion).toBeNull();
    expect(items[0]?.versionTransitionLabel).toBeNull();
  });

  it('本地版本更低 → update_available 且带 v1 → v2 过渡标签', () => {
    const items = diffCloudPacksWithLibrary([makeEntry()], [makeLocalBook({ packVersion: 1 })]);
    expect(items[0]?.status).toBe('update_available');
    expect(items[0]?.localBookId).toBe('book-1');
    expect(items[0]?.localPackVersion).toBe(1);
    expect(items[0]?.versionTransitionLabel).toBe('v1 → v2');
  });

  it('本地 packVersion 为 null（老库）→ update_available，按 v0 起算', () => {
    const items = diffCloudPacksWithLibrary(
      [makeEntry({ packVersion: 1 })],
      [makeLocalBook({ packVersion: null })],
    );
    expect(items[0]?.status).toBe('update_available');
    expect(items[0]?.localPackVersion).toBe(0);
    expect(items[0]?.versionTransitionLabel).toBe('v0 → v1');
  });

  it('同版本 → installed 且无过渡标签；本地版本更高（不降级）也 installed', () => {
    const same = diffCloudPacksWithLibrary(
      [makeEntry({ packVersion: 2 })],
      [makeLocalBook({ packVersion: 2 })],
    );
    expect(same[0]?.status).toBe('installed');
    expect(same[0]?.versionTransitionLabel).toBeNull();
    expect(same[0]?.localPackVersion).toBe(2);

    const newerLocal = diffCloudPacksWithLibrary(
      [makeEntry({ packVersion: 1 })],
      [makeLocalBook({ packVersion: 3 })],
    );
    expect(newerLocal[0]?.status).toBe('installed');
    expect(newerLocal[0]?.versionTransitionLabel).toBeNull();
  });

  it('保持 manifestPacks 原顺序', () => {
    const items = diffCloudPacksWithLibrary(
      [
        makeEntry({ packId: 'pack-b', packVersion: 5 }),
        makeEntry({ packId: 'pack-a', packVersion: 1 }),
        makeEntry({ packId: 'pack-c', packVersion: 2 }),
      ],
      [makeLocalBook({ id: 'book-b', packId: 'pack-b', packVersion: 4 })],
    );
    expect(items.map((item) => item.entry.packId)).toEqual(['pack-b', 'pack-a', 'pack-c']);
    expect(items[0]?.status).toBe('update_available');
    expect(items[0]?.versionTransitionLabel).toBe('v4 → v5');
    expect(items[1]?.status).toBe('not_installed');
    expect(items[2]?.status).toBe('not_installed');
  });

  it('本地 packId 为 null（纯本地导入）的书不参与对比', () => {
    const items = diffCloudPacksWithLibrary(
      [makeEntry({ packId: 'pack-a', packVersion: 1 })],
      [makeLocalBook({ id: 'book-local', packId: null, packVersion: null })],
    );
    expect(items[0]?.status).toBe('not_installed');
    expect(items[0]?.localBookId).toBeNull();
  });
});

describe('formatByteSize', () => {
  it('非法与 <=0 一律 0 B', () => {
    expect(formatByteSize(0)).toBe('0 B');
    expect(formatByteSize(-5)).toBe('0 B');
    expect(formatByteSize(Number.NaN)).toBe('0 B');
    expect(formatByteSize(Number.POSITIVE_INFINITY)).toBe('0 B');
  });

  it('字节区间', () => {
    expect(formatByteSize(1)).toBe('1 B');
    expect(formatByteSize(1023.4)).toBe('1023 B');
  });

  it('KB 区间保留 1 位小数并去掉尾随 .0', () => {
    expect(formatByteSize(1024)).toBe('1 KB');
    expect(formatByteSize(2048)).toBe('2 KB');
    expect(formatByteSize(1536)).toBe('1.5 KB');
    expect(formatByteSize(12.5 * 1024)).toBe('12.5 KB');
  });

  it('MB 区间', () => {
    expect(formatByteSize(1024 * 1024)).toBe('1 MB');
    expect(formatByteSize(3.2 * 1024 * 1024)).toBe('3.2 MB');
  });
});

describe('formatCloudPackMeta', () => {
  it('拼接 版本 · 章 · 题 · 大小', () => {
    expect(formatCloudPackMeta(makeEntry({ packVersion: 3, chapterCount: 5, questionCount: 21, sizeBytes: 2048 }))).toBe(
      'v3 · 5 章 · 21 题 · 2 KB',
    );
    expect(formatCloudPackMeta(makeEntry({ sizeBytes: 0 }))).toBe('v2 · 3 章 · 12 题 · 0 B');
  });
});

describe('describeCloudPackApplyToast', () => {
  it('inserted / upgraded / unchanged 三态文案', () => {
    expect(describeCloudPackApplyToast({ action: 'inserted', title: '提问的艺术', packVersion: 1 })).toBe(
      '《提问的艺术》已加入书房',
    );
    expect(describeCloudPackApplyToast({ action: 'upgraded', title: '提问的艺术', packVersion: 2 })).toBe(
      '《提问的艺术》已升级至 v2，历史进度与批注已无损对齐',
    );
    expect(describeCloudPackApplyToast({ action: 'unchanged', title: '提问的艺术', packVersion: 2 })).toBe(
      '《提问的艺术》已是 v2，无需重复下载',
    );
  });
});

// ---------------------------------------------------------------------------
// 21 本内置书 + 9 本云端书库（book-22..30）协同（VAN-405 / VAN-418）
// ---------------------------------------------------------------------------

const CLOUD_PACK_IDS = [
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

const NEW_CLOUD_PACK_IDS = [
  'book-28-bie-rang-hou-zi-tiao-hui-bei-shang',
  'book-29-xue-hui-shuo-bu',
  'book-30-jie-xian',
] as const;

const REAL_CLOUD_PACKS_DIR = fileURLToPath(
  new URL('../../../../../../books/_cloud_packs', import.meta.url).href,
);

interface CloudPackFixture {
  readonly schemaVersion: string;
  readonly packId: string;
  readonly packVersion: number;
  readonly book: Record<string, unknown>;
  readonly chapters: readonly {
    readonly id: string;
    readonly index: number;
    readonly title: string;
    readonly paragraphs: readonly string[];
  }[];
  readonly knowledgeCards: readonly Record<string, unknown>[];
  readonly questions: readonly Record<string, unknown>[];
  readonly inspirations: readonly Record<string, unknown>[];
  readonly roleplayScenarios: readonly Record<string, unknown>[];
}

/** 外部 `_cloud_packs` 不存在时的结构完整夹具（章节/卡/三题型/灵感/对抗剧本）。 */
function buildFallbackCloudPack(packId: string, index: number): CloudPackFixture {
  const paragraph = `第 ${index + 1} 本云端测试书的原文段落。`;
  return {
    schemaVersion: '1.0',
    packId,
    packVersion: 1,
    book: {
      title: `云端测试书 ${index + 1}`,
      author: '测试作者',
      kind: 'methodology',
      subtitle: '21+9 协同测试',
      summary: '用于验证 21 本内置书与 9 本云端书包协同入库。',
      cover: {},
    },
    chapters: [{ id: 'ch-1', index: 0, title: '第一章', paragraphs: [paragraph] }],
    knowledgeCards: [
      {
        id: 'card-1',
        title: '测试知识卡',
        frontTrigger: '触发面',
        backInsight: '洞见面',
        chapterIndex: 0,
        evidenceQuote: paragraph,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    questions: [
      {
        id: 'q-1',
        type: 'single_choice',
        prompt: '单选题干',
        options: ['甲', '乙'],
        correctOptionIndex: 0,
        referenceAnswer: '甲',
        explanation: '解析',
        evidenceQuote: paragraph,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: 'q-2',
        type: 'true_false',
        prompt: '判断题干',
        correctAnswer: true,
        referenceAnswer: '正确',
        explanation: '解析',
        evidenceQuote: paragraph,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: 'q-3',
        type: 'subjective',
        prompt: '主观题干',
        rubric: ['要点一'],
        referenceAnswer: '参考答案',
        explanation: '解析',
        evidenceQuote: paragraph,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    inspirations: [
      {
        id: 'ins-1',
        quote: paragraph,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    roleplayScenarios: [
      {
        id: 'rp-1',
        title: '测试对练剧本',
        context: '对练背景',
        opponentOpening: '对手开场',
        goal: '对练目标',
        rubric: ['要点一'],
      },
    ],
  };
}

/** 优先读取本机真实 `_cloud_packs` 9 本，缺失时回退结构完整夹具。 */
function loadCloudPacks(): CloudPackFixture[] {
  return CLOUD_PACK_IDS.map((packId, index) => {
    const filePath = joinPath(REAL_CLOUD_PACKS_DIR, `${packId}.glint.json`);
    if (existsSync(filePath)) {
      return JSON.parse(readFileSync(filePath, 'utf8')) as CloudPackFixture;
    }
    return buildFallbackCloudPack(packId, index);
  });
}

/** 校验某本云端书包入库后的章节 / 知识卡 / 题目 / 对抗剧本 / 金句与练习范围完整一致。 */
async function assertInstalledPackComplete(
  driver: Parameters<typeof listPracticeScopeBooks>[0],
  bookId: string,
  pack: CloudPackFixture,
): Promise<void> {
  const detail = await getBookDetail(driver, bookId);
  expect(detail).not.toBeNull();
  expect(detail?.chapters).toHaveLength(pack.chapters.length);
  expect(detail?.questionCount).toBe(pack.questions.length);

  const chapterRow = await driver.getFirst<{ readonly n: number }>(
    'SELECT COUNT(*) AS n FROM chapters WHERE book_id = ? AND archived = 0',
    [bookId],
  );
  const cardRow = await driver.getFirst<{ readonly n: number }>(
    'SELECT COUNT(*) AS n FROM knowledge_cards WHERE book_id = ? AND archived = 0',
    [bookId],
  );
  const questionRow = await driver.getFirst<{ readonly n: number }>(
    'SELECT COUNT(*) AS n FROM questions WHERE book_id = ? AND archived = 0',
    [bookId],
  );
  const inspirationRow = await driver.getFirst<{
    readonly n: number;
    readonly nonEmpty: number | null;
  }>(
    "SELECT COUNT(*) AS n, SUM(CASE WHEN quote <> '' THEN 1 ELSE 0 END) AS nonEmpty FROM inspirations WHERE book_id = ? AND archived = 0",
    [bookId],
  );
  const scenarioRow = await driver.getFirst<{ readonly n: number }>(
    'SELECT COUNT(*) AS n FROM roleplay_scenarios WHERE book_id = ? AND archived = 0',
    [bookId],
  );
  expect(chapterRow?.n).toBe(pack.chapters.length);
  expect(cardRow?.n).toBe(pack.knowledgeCards.length);
  expect(questionRow?.n).toBe(pack.questions.length);
  expect(inspirationRow?.n).toBe(pack.inspirations.length);
  expect(inspirationRow?.nonEmpty).toBe(pack.inspirations.length);
  expect(scenarioRow?.n).toBe(pack.roleplayScenarios.length);

  const scopeBooks = await listPracticeScopeBooks(driver);
  const scope = scopeBooks.find((item) => item.bookId === bookId);
  expect(scope).toBeDefined();
  expect(scope?.questionCount).toBe(pack.questions.length);
  expect(scope?.cardCount).toBe(pack.knowledgeCards.length);
  expect(scope?.scenarioCount).toBe(pack.roleplayScenarios.length);
}

describe('21 本内置（book-01..21）+ 9 本云端（book-22..30）= 30 本全库协同（VAN-405 / VAN-418）', () => {
  it('初始 21 本内置书不变；9 本云端全部 not_installed/下载；依次入库 book-28/29/30 后本地 22→24 本且内容完整可读可练', async () => {
    const cloudPacks = loadCloudPacks();
    const env = await createCloudTestEnv();
    const admin = await env.createDevice('admin');
    const member = await env.createDevice('member');
    try {
      // 1) 本机已装 21 本内置书
      await bootstrapLocalDatabase(member.driver);
      await seedRemainingDemoBooks(member.driver, { yieldBetweenBooks: false });
      const initialBooks = await listLibraryBooks(member.driver);
      expect(initialBooks).toHaveLength(21);
      expect(new Set(initialBooks.map((book) => book.packId))).toEqual(new Set(DEMO_BOOK_PACK_IDS));

      // 2) 建院 + 邀请成员
      const bootstrap = await bootstrapNewClub(
        admin.driver,
        admin.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
          clubName: '协同测试书院',
          adminDisplayName: '院长',
        },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(bootstrap.ok).toBe(true);
      if (!bootstrap.ok) throw new Error('建院失败');

      const invite = await createAdminInvite(
        admin.driver,
        admin.secrets,
        { note: '协同测试成员' },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(invite.ok).toBe(true);
      if (!invite.ok) throw new Error('签发邀请失败');

      const join = await joinClubWithInvite(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: invite.data.code,
          displayName: '测试成员',
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(join.ok).toBe(true);
      if (!join.ok) throw new Error('成员加入失败');

      // 3) 管理员逆序上传 9 本云端书包并推进时钟，使云端 manifest 顺序为 book-22 → book-30
      for (let index = cloudPacks.length - 1; index >= 0; index -= 1) {
        const pack = cloudPacks[index]!;
        env.clock.nowMs += 1000;
        const upload = await uploadPackToClub(
          admin.driver,
          admin.secrets,
          { packId: pack.packId, rawText: JSON.stringify(pack) },
          { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
        );
        expect(upload.ok, `${pack.packId} 上传失败`).toBe(true);
      }

      // 4) 成员拉取云端清单：顺序保持 book-22 → book-30
      const manifestResult = await fetchCloudPackManifest(member.driver, member.secrets, {
        fetchImpl: member.fetchImpl,
      });
      expect(manifestResult.ok).toBe(true);
      if (!manifestResult.ok) throw new Error('拉取云端清单失败');
      expect(manifestResult.manifest.packs.map((entry) => entry.packId)).toEqual([...CLOUD_PACK_IDS]);

      // 5) 初始 diff：9 本全部 not_installed，操作文案「下载」，顺序不变
      const initialLocalBooks: CloudPackLocalBook[] = initialBooks.map((book) => ({
        id: book.id,
        packId: book.packId,
        packVersion: book.packVersion,
      }));
      const initialDiff = diffCloudPacksWithLibrary(manifestResult.manifest.packs, initialLocalBooks);
      expect(initialDiff.map((item) => item.entry.packId)).toEqual([...CLOUD_PACK_IDS]);
      expect(initialDiff.every((item) => item.status === 'not_installed')).toBe(true);
      const initialView = buildCloudPackViewItems(manifestResult.manifest.packs, initialLocalBooks);
      expect(initialView.every((item) => item.actionLabel === '下载')).toBe(true);
      // 6) 依次下载新增的 book-28/29/30：首次入库后本地书房为 22 本（21 内置 + 1 云端），
      //    三本合计覆盖新增 44 张知识卡体系，其余 6 本《毛选》保持 not_installed。
      const downloadedBookIds: string[] = [];
      for (const [offset, packId] of NEW_CLOUD_PACK_IDS.entries()) {
        const targetPack = cloudPacks.find((pack) => pack.packId === packId);
        expect(targetPack, `${packId} 应在云端清单元数据中`).toBeDefined();
        if (!targetPack) throw new Error(`缺少云端书包：${packId}`);

        const manifestEntry = manifestResult.manifest.packs.find((entry) => entry.packId === targetPack.packId);
        expect(manifestEntry, `${packId} 应有清单元数据`).toBeDefined();

        const apply = await downloadAndApplyCloudPack(
          member.driver,
          member.secrets,
          targetPack.packId,
          {
            fetchImpl: member.fetchImpl,
            nowMs: env.clock.nowMs,
            ...(manifestEntry !== undefined ? { expectedManifestEntry: manifestEntry } : {}),
          },
        );
        expect(apply.ok).toBe(true);
        if (!apply.ok) throw new Error(`下载失败：${apply.errorCode ?? apply.kind}`);
        expect(apply.action).toBe('inserted');
        expect(apply.packVersion).toBe(1);
        downloadedBookIds.push(apply.bookId);

        // 本地书籍总数逐步变为 22 / 23 / 24，21 本内置书零影响
        const expectedCount = 22 + offset;
        const booksNow = await listLibraryBooks(member.driver);
        expect(booksNow).toHaveLength(expectedCount);
        const packIdsNow = booksNow.map((book) => book.packId);
        for (const builtinPackId of DEMO_BOOK_PACK_IDS) {
          expect(packIdsNow, `内置书 ${builtinPackId} 应保持存在`).toContain(builtinPackId);
        }
        const installedBook = booksNow.find((book) => book.packId === targetPack.packId);
        expect(installedBook).toBeDefined();
        expect(installedBook?.id).toBe(apply.bookId);
        expect(installedBook?.packVersion).toBe(1);
        expect(installedBook?.chapterCount).toBe(targetPack.chapters.length);
        expect(installedBook?.questionCount).toBe(targetPack.questions.length);

        // 再次 diff：已入库的 installed，未入库的 not_installed，9 本顺序始终 book-22 → book-30
        const localBooksNow: CloudPackLocalBook[] = booksNow.map((book) => ({
          id: book.id,
          packId: book.packId,
          packVersion: book.packVersion,
        }));
        const diffNow = diffCloudPacksWithLibrary(manifestResult.manifest.packs, localBooksNow);
        expect(diffNow.map((item) => item.entry.packId)).toEqual([...CLOUD_PACK_IDS]);
        const installedDiff = diffNow.find((item) => item.entry.packId === targetPack.packId);
        expect(installedDiff?.status).toBe('installed');
        expect(installedDiff?.localBookId).toBe(apply.bookId);
        expect(installedDiff?.localPackVersion).toBe(1);
        expect(installedDiff?.versionTransitionLabel).toBeNull();
        expect(diffNow.filter((item) => item.status === 'not_installed')).toHaveLength(9 - (offset + 1));

        const viewNow = buildCloudPackViewItems(manifestResult.manifest.packs, localBooksNow);
        const installedView = viewNow.find((item) => item.entry.packId === targetPack.packId);
        expect(installedView?.actionLabel).toBe('已装 v1');

        // 完整可读可练：章节 / 知识卡 / 题目 / 对抗剧本 / 金句与练习范围全部一致
        await assertInstalledPackComplete(member.driver, apply.bookId, targetPack);
      }

      // 7) 三本新增书的知识卡（真实 `_cloud_packs` 下合计 44 张）全部落库
      const newPackIdSet = new Set<string>(NEW_CLOUD_PACK_IDS);
      const allRealNewPacksPresent = NEW_CLOUD_PACK_IDS.every((packId) =>
        existsSync(joinPath(REAL_CLOUD_PACKS_DIR, `${packId}.glint.json`)),
      );
      const expectedNewCards = cloudPacks
        .filter((pack) => newPackIdSet.has(pack.packId))
        .reduce((sum, pack) => sum + pack.knowledgeCards.length, 0);
      if (allRealNewPacksPresent) {
        expect(expectedNewCards).toBe(44);
      }
      const cardsTotalRow = await member.driver.getFirst<{ readonly n: number }>(
        'SELECT COUNT(*) AS n FROM knowledge_cards WHERE book_id IN (?, ?, ?) AND archived = 0',
        downloadedBookIds,
      );
      expect(cardsTotalRow?.n).toBe(expectedNewCards);

      // 8) 最终 diff：3 本新增 installed / 已装 v1，其余 6 本《毛选》仍 not_installed / 下载
      const finalBooks = await listLibraryBooks(member.driver);
      expect(finalBooks).toHaveLength(24);
      const finalLocalBooks: CloudPackLocalBook[] = finalBooks.map((book) => ({
        id: book.id,
        packId: book.packId,
        packVersion: book.packVersion,
      }));
      const finalDiff = diffCloudPacksWithLibrary(manifestResult.manifest.packs, finalLocalBooks);
      expect(finalDiff.map((item) => item.entry.packId)).toEqual([...CLOUD_PACK_IDS]);
      expect(finalDiff.filter((item) => item.status === 'installed').map((item) => item.entry.packId))
        .toEqual([...NEW_CLOUD_PACK_IDS]);
      expect(finalDiff.filter((item) => item.status === 'not_installed')).toHaveLength(6);
      const finalView = buildCloudPackViewItems(manifestResult.manifest.packs, finalLocalBooks);
      for (const item of finalView) {
        if (newPackIdSet.has(item.entry.packId)) {
          expect(item.actionLabel).toBe('已装 v1');
        } else {
          expect(item.actionLabel).toBe('下载');
        }
      }
    } finally {
      await member.driver.close().catch(() => undefined);
      await admin.driver.close().catch(() => undefined);
      await env.close();
    }
  }, 180_000);

  it('整包清单完整性校验与正文读取超时守卫（M-04 / N-03）', async () => {
    const env = await createCloudTestEnv();
    const admin = await env.createDevice('integrity-admin');
    const member = await env.createDevice('integrity-member');
    try {
      const boot = await bootstrapNewClub(
        admin.driver,
        admin.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
          clubName: '校验书院',
          adminDisplayName: '院长',
        },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(boot.ok).toBe(true);
      const inv = await createAdminInvite(
        admin.driver,
        admin.secrets,
        { note: '校验成员' },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(inv.ok).toBe(true);
      if (!inv.ok) return;
      const joined = await joinClubWithInvite(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: inv.data.code,
          displayName: '校验成员',
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joined.ok).toBe(true);

      const samplePack = buildFallbackCloudPack('book-integrity-test', 0);
      const sampleBytes = new TextEncoder().encode(JSON.stringify(samplePack));
      const sampleSha = computeRawBytesSha256Hex(sampleBytes);

      const makePackFetch = (headersOverrides?: Record<string, string>): typeof fetch =>
        (async () =>
          new Response(sampleBytes, {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'x-glint-pack-version': '1',
              ...headersOverrides,
            },
          })) as unknown as typeof fetch;

      // 1) sizeBytes 不一致 → 拒绝入库
      const badSize = await downloadAndApplyCloudPack(
        member.driver,
        member.secrets,
        samplePack.packId,
        {
          fetchImpl: makePackFetch(),
          expectedManifestEntry: {
            packId: samplePack.packId,
            packVersion: 1,
            sizeBytes: sampleBytes.byteLength + 1,
            sha256: sampleSha,
          },
        },
      );
      expect(badSize.ok).toBe(false);
      if (!badSize.ok) {
        expect(badSize.errorCode).toBe('import.corrupted_file');
      }

      // 2) sha256 不一致 → 拒绝入库
      const badSha = await downloadAndApplyCloudPack(
        member.driver,
        member.secrets,
        samplePack.packId,
        {
          fetchImpl: makePackFetch(),
          expectedManifestEntry: {
            packId: samplePack.packId,
            packVersion: 1,
            sizeBytes: sampleBytes.byteLength,
            sha256: '00'.repeat(32),
          },
        },
      );
      expect(badSha.ok).toBe(false);
      if (!badSha.ok) {
        expect(badSha.errorCode).toBe('import.corrupted_file');
      }

      // 3) 响应头版本与正文版本不一致 → 拒绝入库
      const badHeaderVer = await downloadAndApplyCloudPack(
        member.driver,
        member.secrets,
        samplePack.packId,
        {
          fetchImpl: makePackFetch({ 'x-glint-pack-version': '99' }),
          expectedManifestEntry: {
            packId: samplePack.packId,
            packVersion: 1,
            sizeBytes: sampleBytes.byteLength,
            sha256: sampleSha,
          },
        },
      );
      expect(badHeaderVer.ok).toBe(false);
      if (!badHeaderVer.ok) {
        expect(badHeaderVer.errorCode).toBe('import.corrupted_file');
      }

      // 4) 正文读取阶段卡住超时（N-03）：超时定时器仍在生效，不会无限挂起
      const hungBodyFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => ({
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }),
        text: () => Promise.reject(new Error('unused')),
      })) as unknown as typeof fetch;

      const timedOut = await downloadAndApplyCloudPack(
        member.driver,
        member.secrets,
        samplePack.packId,
        { fetchImpl: hungBodyFetch, timeoutMs: 30 },
      );
      expect(timedOut.ok).toBe(false);
      if (!timedOut.ok) {
        expect(timedOut.kind).toBe('timeout');
      }

      // 以上 4 次失败均未写入任何书目。
      const booksAfterFailures = await listLibraryBooks(member.driver);
      expect(booksAfterFailures.some((book) => book.packId === samplePack.packId)).toBe(false);
    } finally {
      await member.driver.close().catch(() => undefined);
      await admin.driver.close().catch(() => undefined);
      await env.close();
    }
  });
});
