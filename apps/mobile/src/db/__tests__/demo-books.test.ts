/**
 * 内置示范书包全库 21 本质量门禁（VAN-239 / T-VAN-373）。
 *
 * 这里的断言全部基于 `@glint/core` 的真实实现：
 * - `parseAndNormalizeBookPack` 严格校验结构并现算权威哈希（外部哈希偏差会记入 warnings）；
 * - `verifyEvidenceQuote` 逐字校验每条证据引文确实出现在所指段落里。
 *
 * 目的：任何一句「编造的引文」都会让测试失败，而不是悄悄进库。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  parseAndNormalizeBookPack,
  verifyEvidenceQuote,
  type BookPack,
  type BookPackQuestion,
} from '@glint/core';

import { parseDemoBookSeedVersion } from '../bootstrap';
import {
  DEMO_BOOK_CATALOG,
  DEMO_BOOK_PACK_IDS,
  DEMO_BOOK_SEED_VERSION,
  loadAllDemoBookPacks,
  loadDemoBookPack,
  loadPrimaryDemoBookPack,
} from '../demo-packs';

/** 唯一主推示范书《关键对话（原书第2版）》：目录第 0 本，packVersion 2。 */
const GUAN_JIAN_DUI_HUA_PACK_ID = 'book-10-guan-jian-dui-hua';

function paragraphAt(pack: BookPack, chapterIndex: number, paragraphIndex: number): string | null {
  const chapter = (pack.chapters ?? []).find((entry) => entry.index === chapterIndex);
  if (chapter === undefined) {
    return null;
  }
  return chapter.paragraphs[paragraphIndex] ?? null;
}

function questionTypes(pack: BookPack): Set<BookPackQuestion['type']> {
  return new Set(pack.questions.map((question) => question.type));
}

/** 解析主推示范书《关键对话》并断言解析过程零告警。 */
function parsedGuanJianPack(): BookPack {
  const { pack, warnings } = parseAndNormalizeBookPack(loadPrimaryDemoBookPack());
  expect(warnings, `《${pack.book.title}》的外部 contentHash 存在告警`).toEqual([]);
  expect(pack.packId).toBe(GUAN_JIAN_DUI_HUA_PACK_ID);
  return pack;
}

describe('内置示范书包目录（V4 全库 21 本）', () => {
  it('种子版本为 v4，目录 21 本，首本为《关键对话》，顺序与白名单完全一致', () => {
    expect(DEMO_BOOK_SEED_VERSION).toBe('v4');
    expect(DEMO_BOOK_PACK_IDS).toHaveLength(21);
    expect(DEMO_BOOK_PACK_IDS[0]).toBe(GUAN_JIAN_DUI_HUA_PACK_ID);
    expect(DEMO_BOOK_CATALOG.map((entry) => entry.packId)).toEqual([...DEMO_BOOK_PACK_IDS]);
  });

  it('目录 21 项的静态 title 与 author 与真实 .glint.json 严格一致', () => {
    expect(DEMO_BOOK_CATALOG).toHaveLength(21);
    for (const entry of DEMO_BOOK_CATALOG) {
      const url = new URL(
        `../../../assets/demo-books/${entry.packId}.glint.json`,
        import.meta.url,
      );
      const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as {
        readonly book: { readonly title: string; readonly author: string };
      };
      expect(entry.title, `${entry.packId} 的 title 必须与真实书一致`).toBe(raw.book.title);
      expect(entry.author, `${entry.packId} 的 author 必须与真实书一致`).toBe(raw.book.author);
      expect(entry.title.trim().length).toBeGreaterThan(0);
      expect(entry.author.trim().length).toBeGreaterThan(0);
    }
  });

  it(
    '全库 21 本：解析零告警、packId 与 packVersion 匹配目录、章节索引连续、段落非空、三题型齐全、总题数 1135',
    () => {
      const rawPacks = loadAllDemoBookPacks();
      expect(rawPacks).toHaveLength(21);
      let totalQuestions = 0;
      for (let index = 0; index < DEMO_BOOK_CATALOG.length; index += 1) {
        const entry = DEMO_BOOK_CATALOG[index];
        if (entry === undefined) {
          throw new Error(`DEMO_BOOK_CATALOG 缺少 index ${index} 的目录项`);
        }
        const { pack, warnings } = parseAndNormalizeBookPack(rawPacks[index]);
        expect(warnings, `《${pack.book.title}》的外部 contentHash 存在告警`).toEqual([]);
        expect(pack.packId).toBe(entry.packId);
        expect(pack.packVersion).toBe(entry.expectedPackVersion);

        const chapters = pack.chapters ?? [];
        expect(chapters.length, `《${pack.book.title}》应至少有 1 章`).toBeGreaterThan(0);
        expect(chapters.map((chapter) => chapter.index)).toEqual(chapters.map((_, i) => i));
        for (const chapter of chapters) {
          expect(chapter.paragraphs.length).toBeGreaterThan(0);
          for (const paragraph of chapter.paragraphs) {
            expect(paragraph.trim().length).toBeGreaterThan(0);
          }
          expect(chapter.contentHash).toMatch(/^[0-9a-f]{64}$/);
        }

        expect(
          questionTypes(pack),
          `《${pack.book.title}》应同时覆盖三种题型`,
        ).toEqual(new Set(['single_choice', 'true_false', 'subjective']));
        for (const question of pack.questions) {
          if (question.type === 'subjective') {
            expect(
              question.rubric?.length ?? 0,
              `《${pack.book.title}》主观题 ${question.id} 的 rubric 不能为空`,
            ).toBeGreaterThanOrEqual(1);
          }
          expect(question.contentHash).toMatch(/^[0-9a-f]{64}$/);
        }
        totalQuestions += pack.questions.length;
      }
      expect(totalQuestions).toBe(1135);
    },
    120_000,
  );
});

describe('内置示范书包（全库 21 本）：证据引文 100% 真实对齐', () => {
  it(
    '全部 1135 道题、全部知识卡与全部灵感的引文都能在 evidenceLocator 指向段落中逐字命中',
    () => {
      const rawPacks = loadAllDemoBookPacks();
      let questionEvidenceCount = 0;
      let cardEvidenceCount = 0;
      let inspirationEvidenceCount = 0;
      let totalCards = 0;
      let totalInspirations = 0;
      for (let index = 0; index < DEMO_BOOK_CATALOG.length; index += 1) {
        const entry = DEMO_BOOK_CATALOG[index];
        if (entry === undefined) {
          throw new Error(`DEMO_BOOK_CATALOG 缺少 index ${index} 的目录项`);
        }
        const { pack } = parseAndNormalizeBookPack(rawPacks[index]);
        expect(pack.packId).toBe(entry.packId);

        for (const question of pack.questions) {
          const locator = question.evidenceLocator;
          expect(
            locator,
            `《${pack.book.title}》题目 ${question.id} 缺少 evidenceLocator`,
          ).toBeDefined();
          if (locator === undefined) {
            continue;
          }
          const paragraph = paragraphAt(pack, locator.chapterIndex, locator.paragraphIndex);
          expect(paragraph, `题目 ${question.id} 的定位段落不存在`).not.toBeNull();
          const verification = verifyEvidenceQuote(question.evidenceQuote, paragraph ?? '');
          expect(
            verification.verified,
            `题目 ${question.id} 引文未命中：${question.evidenceQuote}`,
          ).toBe(true);
          questionEvidenceCount += 1;
        }

        for (const card of pack.knowledgeCards) {
          expect(
            card.evidenceLocator,
            `《${pack.book.title}》知识卡 ${card.id} 缺少 evidenceLocator`,
          ).toBeDefined();
          expect(
            card.evidenceQuote,
            `《${pack.book.title}》知识卡 ${card.id} 缺少 evidenceQuote`,
          ).toBeDefined();
          if (card.evidenceLocator === undefined || card.evidenceQuote === undefined) {
            continue;
          }
          const paragraph = paragraphAt(pack, card.evidenceLocator.chapterIndex, card.evidenceLocator.paragraphIndex);
          expect(paragraph, `知识卡 ${card.id} 的定位段落不存在`).not.toBeNull();
          const verification = verifyEvidenceQuote(card.evidenceQuote, paragraph ?? '');
          expect(
            verification.verified,
            `知识卡 ${card.id} 引文未命中：${card.evidenceQuote}`,
          ).toBe(true);
          cardEvidenceCount += 1;
        }
        totalCards += pack.knowledgeCards.length;

        for (const inspiration of pack.inspirations) {
          expect(
            inspiration.evidenceLocator,
            `《${pack.book.title}》灵感 ${inspiration.id} 缺少 evidenceLocator`,
          ).toBeDefined();
          if (inspiration.evidenceLocator === undefined) {
            continue;
          }
          const paragraph = paragraphAt(
            pack,
            inspiration.evidenceLocator.chapterIndex,
            inspiration.evidenceLocator.paragraphIndex,
          );
          expect(paragraph, `灵感 ${inspiration.id} 的定位段落不存在`).not.toBeNull();
          const verification = verifyEvidenceQuote(inspiration.quote, paragraph ?? '');
          expect(
            verification.verified,
            `灵感 ${inspiration.id} 引文未命中：${inspiration.quote}`,
          ).toBe(true);
          inspirationEvidenceCount += 1;
        }
        totalInspirations += pack.inspirations.length;
      }

      // 数量硬门禁：任何一项缺失都会让校验计数低于总数而失败。
      expect(questionEvidenceCount).toBe(1135);
      expect(totalCards).toBeGreaterThan(0);
      expect(cardEvidenceCount).toBe(totalCards);
      expect(totalInspirations).toBeGreaterThan(0);
      expect(inspirationEvidenceCount).toBe(totalInspirations);
    },
    120_000,
  );
});

describe('内置示范书包（《关键对话》）：结构与内容质量', () => {
  it('《关键对话》：13 章索引连续、每段非空、共 1556 段', () => {
    const pack = parsedGuanJianPack();
    const chapters = pack.chapters ?? [];
    expect(chapters).toHaveLength(13);
    expect(chapters.map((chapter) => chapter.index)).toEqual(chapters.map((_, index) => index));
    let paragraphCount = 0;
    for (const chapter of chapters) {
      expect(chapter.paragraphs.length).toBeGreaterThan(0);
      for (const paragraph of chapter.paragraphs) {
        expect(paragraph.trim().length).toBeGreaterThan(0);
        paragraphCount += 1;
      }
      expect(chapter.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(paragraphCount).toBe(1556);
  });

  it('《关键对话》：20 张知识卡，正反面与行动步骤齐全', () => {
    const pack = parsedGuanJianPack();
    expect(pack.knowledgeCards).toHaveLength(20);
    for (const card of pack.knowledgeCards) {
      expect(card.frontTrigger.length).toBeGreaterThan(0);
      expect(card.backInsight.length).toBeGreaterThan(0);
      expect(card.commonPitfall?.length ?? 0).toBeGreaterThan(0);
      expect(card.actionStep?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it('《关键对话》：70 题，三种题型全覆盖且主观题 rubric 非空', () => {
    const pack = parsedGuanJianPack();
    expect(pack.questions).toHaveLength(70);
    expect(questionTypes(pack)).toEqual(new Set(['single_choice', 'true_false', 'subjective']));
    for (const question of pack.questions) {
      if (question.type === 'subjective') {
        expect(question.rubric?.length ?? 0).toBeGreaterThanOrEqual(1);
      }
      expect(question.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('《关键对话》：14 条灵感与 6 个对练剧本，封面为 rose / overlapping_discs', () => {
    const pack = parsedGuanJianPack();
    expect(pack.inspirations).toHaveLength(14);
    expect(pack.roleplayScenarios).toHaveLength(6);
    expect(pack.book).toMatchObject({
      kind: 'methodology',
      cover: { hue: 'rose', motif: 'overlapping_discs' },
    });
  });

  it('loadPrimaryDemoBookPack 返回主推书包 raw 且 packId 正确，未知 packId 返回 null', () => {
    const raw = loadPrimaryDemoBookPack();
    const { pack } = parseAndNormalizeBookPack(raw);
    expect(pack.packId).toBe(GUAN_JIAN_DUI_HUA_PACK_ID);
    expect(pack.packVersion).toBe(2);
    expect(loadDemoBookPack('book-does-not-exist')).toBeNull();
  });
});

describe('N03-R2 目录种子版本解析（v<n>）', () => {
  it('合法版本号解析为正整数，非法 / 缺失返回 null', () => {
    expect(parseDemoBookSeedVersion('v4')).toBe(4);
    expect(parseDemoBookSeedVersion('v10')).toBe(10);
    expect(parseDemoBookSeedVersion(' v5 ')).toBe(5);
    expect(parseDemoBookSeedVersion(null)).toBeNull();
    expect(parseDemoBookSeedVersion('v0')).toBeNull();
    expect(parseDemoBookSeedVersion('v')).toBeNull();
    expect(parseDemoBookSeedVersion('4')).toBeNull();
    expect(parseDemoBookSeedVersion('v4-beta')).toBeNull();
  });
});
