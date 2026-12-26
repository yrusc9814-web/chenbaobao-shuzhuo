/**
 * 内置示范书包内容质量与证据对齐（VAN-239）。
 *
 * 这里的断言全部基于 `@glint/core` 的真实实现：
 * - `parseAndNormalizeBookPack` 严格校验结构并现算权威哈希（外部哈希偏差会记入 warnings）；
 * - `verifyEvidenceQuote` 逐字校验每条证据引文确实出现在所指段落里。
 *
 * 目的：任何一句「编造的引文」都会让测试失败，而不是悄悄进库。
 */
import { describe, expect, it } from 'vitest';

import {
  parseAndNormalizeBookPack,
  verifyEvidenceQuote,
  type BookPack,
  type BookPackQuestion,
} from '@glint/core';

import { DEMO_BOOK_PACK_IDS, DEMO_BOOK_PACKS } from '../demo-packs';

interface Located {
  readonly label: string;
  readonly quote: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
}

/** 唯一内置示范书：《关键对话（原书第2版）》。 */
const GUAN_JIAN_DUI_HUA_PACK_ID = 'book-10-guan-jian-dui-hua';

function paragraphAt(pack: BookPack, chapterIndex: number, paragraphIndex: number): string | null {
  const chapter = (pack.chapters ?? []).find((entry) => entry.index === chapterIndex);
  if (chapter === undefined) {
    return null;
  }
  return chapter.paragraphs[paragraphIndex] ?? null;
}

function collectLocatedEvidence(pack: BookPack): Located[] {
  const items: Located[] = [];
  for (const question of pack.questions) {
    const locator = question.evidenceLocator;
    if (locator === undefined) {
      continue;
    }
    items.push({
      label: `题目 ${question.id}`,
      quote: question.evidenceQuote,
      chapterIndex: locator.chapterIndex,
      paragraphIndex: locator.paragraphIndex,
    });
  }
  for (const card of pack.knowledgeCards) {
    const locator = card.evidenceLocator;
    if (locator === undefined || card.evidenceQuote === undefined) {
      continue;
    }
    items.push({
      label: `知识卡 ${card.id}`,
      quote: card.evidenceQuote,
      chapterIndex: locator.chapterIndex,
      paragraphIndex: locator.paragraphIndex,
    });
  }
  for (const inspiration of pack.inspirations) {
    const locator = inspiration.evidenceLocator;
    if (locator === undefined) {
      continue;
    }
    items.push({
      label: `灵感 ${inspiration.id}`,
      quote: inspiration.quote,
      chapterIndex: locator.chapterIndex,
      paragraphIndex: locator.paragraphIndex,
    });
  }
  return items;
}

function questionTypes(pack: BookPack): Set<BookPackQuestion['type']> {
  return new Set(pack.questions.map((question) => question.type));
}

/** 解析唯一内置示范书并断言解析过程零告警。 */
function parsedGuanJianPack(): BookPack {
  expect(DEMO_BOOK_PACKS).toHaveLength(1);
  const { pack, warnings } = parseAndNormalizeBookPack(DEMO_BOOK_PACKS[0]);
  expect(warnings, `《${pack.book.title}》的外部 contentHash 存在告警`).toEqual([]);
  expect(pack.packId).toBe(GUAN_JIAN_DUI_HUA_PACK_ID);
  return pack;
}

describe('内置示范书包（《关键对话》）：结构与内容质量', () => {
  it('仅保留 1 本，packId 与白名单一致，且解析零告警', () => {
    expect(DEMO_BOOK_PACKS).toHaveLength(1);
    expect([...DEMO_BOOK_PACK_IDS]).toEqual([GUAN_JIAN_DUI_HUA_PACK_ID]);
    const parsed = DEMO_BOOK_PACKS.map((raw) => parseAndNormalizeBookPack(raw));
    for (const { warnings } of parsed) {
      expect(warnings).toEqual([]);
    }
    expect(parsed.map(({ pack }) => pack.packId)).toEqual([...DEMO_BOOK_PACK_IDS]);
  });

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

  it('《关键对话》：4 张知识卡，正反面与行动步骤齐全', () => {
    const pack = parsedGuanJianPack();
    expect(pack.knowledgeCards).toHaveLength(4);
    for (const card of pack.knowledgeCards) {
      expect(card.frontTrigger.length).toBeGreaterThan(0);
      expect(card.backInsight.length).toBeGreaterThan(0);
      expect(card.commonPitfall?.length ?? 0).toBeGreaterThan(0);
      expect(card.actionStep?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it('《关键对话》：12 题（8 单选 / 2 判断 / 2 主观），三种题型全覆盖', () => {
    const pack = parsedGuanJianPack();
    expect(pack.questions).toHaveLength(12);
    expect(questionTypes(pack)).toEqual(new Set(['single_choice', 'true_false', 'subjective']));
    const counts: Record<BookPackQuestion['type'], number> = {
      single_choice: 0,
      true_false: 0,
      subjective: 0,
    };
    for (const question of pack.questions) {
      counts[question.type] += 1;
      if (question.type === 'subjective') {
        expect(question.rubric?.length ?? 0).toBeGreaterThanOrEqual(1);
      }
      expect(question.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(counts).toEqual({ single_choice: 8, true_false: 2, subjective: 2 });
  });

  it('《关键对话》：4 条灵感与 2 个对练剧本，封面为 rose / overlapping_discs', () => {
    const pack = parsedGuanJianPack();
    expect(pack.inspirations).toHaveLength(4);
    expect(pack.roleplayScenarios).toHaveLength(2);
    expect(pack.book).toMatchObject({
      kind: 'methodology',
      cover: { hue: 'rose', motif: 'overlapping_discs' },
    });
  });
});

describe('内置示范书包（《关键对话》）：证据引文 100% 真实对齐', () => {
  it('所有题目证据引文都能在 evidenceLocator 指向的段落中逐字命中', () => {
    const pack = parsedGuanJianPack();
    let verifiedCount = 0;
    for (const question of pack.questions) {
      const locator = question.evidenceLocator;
      expect(locator, `题目 ${question.id} 缺少 evidenceLocator`).toBeDefined();
      if (locator === undefined) {
        continue;
      }
      const paragraph = paragraphAt(pack, locator.chapterIndex, locator.paragraphIndex);
      expect(paragraph, `题目 ${question.id} 的定位段落不存在`).not.toBeNull();
      const verification = verifyEvidenceQuote(question.evidenceQuote, paragraph ?? '');
      expect(
        verification.verified,
        `题目 ${question.id} 引文未命中：${question.evidenceQuote} / ${paragraph ?? ''}`,
      ).toBe(true);
      verifiedCount += 1;
    }
    expect(verifiedCount).toBe(12);
  });

  it('所有知识卡与灵感引文同样逐字命中', () => {
    const pack = parsedGuanJianPack();
    const evidenceItems = collectLocatedEvidence(pack);
    expect(evidenceItems).toHaveLength(20);
    for (const item of evidenceItems) {
      const paragraph = paragraphAt(pack, item.chapterIndex, item.paragraphIndex);
      expect(paragraph, `${item.label} 的定位段落不存在`).not.toBeNull();
      const verification = verifyEvidenceQuote(item.quote, paragraph ?? '');
      expect(verification.verified, `${item.label} 引文未命中：${item.quote}`).toBe(true);
    }
  });

  it('题目 evidenceLocator 的 chapterIndex 都指向真实存在的章节', () => {
    const pack = parsedGuanJianPack();
    const chapterIndexes = new Set((pack.chapters ?? []).map((chapter) => chapter.index));
    for (const question of pack.questions) {
      const locator = question.evidenceLocator;
      if (locator === undefined) {
        continue;
      }
      expect(chapterIndexes.has(locator.chapterIndex)).toBe(true);
    }
  });
});
