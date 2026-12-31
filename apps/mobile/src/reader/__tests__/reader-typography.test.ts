/**
 * VAN-435：段落角色精排引擎（reader-typography）与 SFNT cmap 能力探测单测。
 *
 * 覆盖：
 * - 段落角色全部边界与优先级（重复章名、结构标题、署名、列表、正文）；
 * - 单段章不隐藏、evidenceParagraphIndex === 0 强制显示、空段与缩进判定；
 * - 章名去重归一化（全/半角冒号、中点、空白）；
 * - 三档间距数值与非法档位 / 字号回落；
 * - 真实内置 TTF 的 U+3000 字形覆盖与人工构造 Format 4 / Format 12 cmap 边界；
 * - 滚动槽位查找与越界输入安全回退。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { ReaderSpacingPreset } from '../../db/app-meta';
import {
  hasSfntGlyphForCodePoint,
  MAX_READER_FONT_BYTES,
  probeSfntGlyphFromReader,
  type SfntFontProbe,
} from '../reader-font-import';
import {
  classifyChapterParagraphs,
  findScrollSlotForParagraphIndex,
  formatParagraphDisplayText,
  normalizeChapterTitleForDedup,
  READER_FIRST_LINE_INDENT,
  READER_SPACING_CONFIG,
  resolveReaderSpacingMetrics,
  shouldIndentParagraph,
} from '../reader-typography';

const BUILTIN_FONT_PATHS = [
  resolve(import.meta.dirname, '../../../assets/fonts/GlintSerifSC-Regular.ttf'),
  resolve(import.meta.dirname, '../../../assets/fonts/GlintReaderKai-Regular.ttf'),
  resolve(import.meta.dirname, '../../../assets/fonts/GlintReaderFangSong-Regular.ttf'),
];

function readFontBytes(filePath: string): Uint8Array {
  return new Uint8Array(readFileSync(filePath));
}

function writeU16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function writeTag(bytes: Uint8Array, offset: number, tag: string): void {
  for (let index = 0; index < tag.length; index += 1) {
    bytes[offset + index] = tag.charCodeAt(index);
  }
}

/** 把 cmap 表包进最小 SFNT（Offset Table + cmap/head 两条表目录）。 */
function buildSfntWithCmap(cmapBytes: Uint8Array): Uint8Array {
  const numTables = 2;
  const directoryEnd = 12 + numTables * 16;
  const cmapOffset = directoryEnd;
  const headOffset = cmapOffset + cmapBytes.length;
  const bytes = new Uint8Array(headOffset + 4);
  writeU32(bytes, 0, 0x00010000);
  writeU16(bytes, 4, numTables);
  writeTag(bytes, 12, 'cmap');
  writeU32(bytes, 12 + 8, cmapOffset);
  writeU32(bytes, 12 + 12, cmapBytes.length);
  writeTag(bytes, 28, 'head');
  writeU32(bytes, 28 + 8, headOffset);
  writeU32(bytes, 28 + 12, 4);
  bytes.set(cmapBytes, cmapOffset);
  return bytes;
}

/** 构造单码点 Format 4 cmap；`useGlyphArray` 为 true 时走 idRangeOffset 寻址路径。 */
function buildFormat4Cmap(
  codePoint: number,
  options: { platformId?: number; useGlyphArray?: boolean } = {},
): Uint8Array {
  const platformId = options.platformId ?? 3;
  const useGlyphArray = options.useGlyphArray ?? false;
  const segCount = 2;
  const subtableLength = 14 + segCount * 2 + 2 + segCount * 2 + segCount * 2 + segCount * 2 + 2;
  const cmap = new Uint8Array(12 + subtableLength);
  writeU16(cmap, 0, 0);
  writeU16(cmap, 2, 1);
  writeU16(cmap, 4, platformId);
  writeU16(cmap, 6, 1);
  writeU32(cmap, 8, 12);
  const sub = 12;
  writeU16(cmap, sub + 0, 4);
  writeU16(cmap, sub + 2, subtableLength);
  writeU16(cmap, sub + 4, 0);
  writeU16(cmap, sub + 6, segCount * 2);
  writeU16(cmap, sub + 8, 0);
  writeU16(cmap, sub + 10, 0);
  writeU16(cmap, sub + 12, 0);
  const endCodes = sub + 14;
  writeU16(cmap, endCodes, codePoint);
  writeU16(cmap, endCodes + 2, 0xffff);
  const reservedPad = endCodes + segCount * 2;
  writeU16(cmap, reservedPad, 0);
  const startCodes = reservedPad + 2;
  writeU16(cmap, startCodes, codePoint);
  writeU16(cmap, startCodes + 2, 0xffff);
  const idDeltas = startCodes + segCount * 2;
  writeU16(cmap, idDeltas, 0);
  writeU16(cmap, idDeltas + 2, 1);
  const idRangeOffsets = idDeltas + segCount * 2;
  if (useGlyphArray) {
    // idRangeOffset 指向 glyphIdArray 首个字：相对当前 idRangeOffsets 槽位的字节偏移（跳过 segCount 个槽位）。
    writeU16(cmap, idRangeOffsets, segCount * 2);
    writeU16(cmap, idRangeOffsets + 2, 0);
    writeU16(cmap, idRangeOffsets + segCount * 2, 7);
  } else {
    writeU16(cmap, idRangeOffsets, 0);
    writeU16(cmap, idRangeOffsets + 2, 0);
  }
  return cmap;
}

/** 构造单码点 Format 12 cmap。 */
function buildFormat12Cmap(codePoint: number, glyphId: number): Uint8Array {
  const cmap = new Uint8Array(12 + 16 + 12);
  writeU16(cmap, 0, 0);
  writeU16(cmap, 2, 1);
  writeU16(cmap, 4, 3);
  writeU16(cmap, 6, 10);
  writeU32(cmap, 8, 12);
  const sub = 12;
  writeU16(cmap, sub, 12);
  writeU16(cmap, sub + 2, 0);
  writeU32(cmap, sub + 4, 28);
  writeU32(cmap, sub + 8, 0);
  writeU32(cmap, sub + 12, 1);
  writeU32(cmap, sub + 16, codePoint);
  writeU32(cmap, sub + 20, codePoint);
  writeU32(cmap, sub + 24, glyphId);
  return cmap;
}

function readU16At(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU32At(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readTagAt(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

/** 测试侧独立解析表目录，得到 `cmap` 区间用于断言读取范围。 */
function locateCmapLayout(bytes: Uint8Array): {
  readonly directoryEnd: number;
  readonly cmapOffset: number;
  readonly cmapLength: number;
} {
  const numTables = readU16At(bytes, 4);
  const directoryEnd = 12 + numTables * 16;
  for (let index = 0; index < numTables; index += 1) {
    const recordOffset = 12 + index * 16;
    if (readTagAt(bytes, recordOffset) === 'cmap') {
      return {
        directoryEnd,
        cmapOffset: readU32At(bytes, recordOffset + 8),
        cmapLength: readU32At(bytes, recordOffset + 12),
      };
    }
  }
  throw new Error('cmap 表不存在');
}

interface RecordingProbe extends SfntFontProbe {
  reads: Array<{ offset: number; length: number }>;
}

/** 用内存字体字节包装 `SfntFontProbe`，记录每次 `read(offset, length)` 调用。 */
function makeRecordingProbe(
  bytes: Uint8Array,
  size: number = bytes.byteLength,
): RecordingProbe {
  const reads: Array<{ offset: number; length: number }> = [];
  return {
    size,
    reads,
    async read(offset: number, length: number): Promise<Uint8Array> {
      reads.push({ offset, length });
      return bytes.subarray(offset, offset + length);
    },
  };
}

/** 仅实体化 12 字节 Offset Table + 2 条表目录（cmap / head），用于声明任意 cmap 区间而不分配表体。 */
function buildSfntDirectoryOnly(cmapOffset: number, cmapLength: number): Uint8Array {
  const numTables = 2;
  const directoryEnd = 12 + numTables * 16;
  const bytes = new Uint8Array(directoryEnd);
  writeU32(bytes, 0, 0x00010000);
  writeU16(bytes, 4, numTables);
  writeTag(bytes, 12, 'cmap');
  writeU32(bytes, 12 + 8, cmapOffset);
  writeU32(bytes, 12 + 12, cmapLength);
  writeTag(bytes, 28, 'head');
  writeU32(bytes, 28 + 8, directoryEnd);
  writeU32(bytes, 28 + 12, 0);
  return bytes;
}

describe('normalizeChapterTitleForDedup', () => {
  it('删除全部空白（含全角空格）并统一冒号与中点', () => {
    expect(normalizeChapterTitleForDedup(' 第一章\u3000开始 ')).toBe('第一章开始');
    expect(normalizeChapterTitleForDedup('第一章：开始')).toBe(
      normalizeChapterTitleForDedup('第一章:开始'),
    );
    const middots = ['·', '・', '•', '‧', '･'].map((dot) => normalizeChapterTitleForDedup(`上${dot}下`));
    expect(new Set(middots).size).toBe(1);
    expect(normalizeChapterTitleForDedup('')).toBe('');
  });
});

describe('resolveReaderSpacingMetrics', () => {
  it('字号 17 时三档行高与段距符合预期', () => {
    expect(resolveReaderSpacingMetrics(17, 'compact')).toEqual({
      lineHeight: 26,
      paragraphGap: 12,
      lineHeightRatio: 1.52,
    });
    expect(resolveReaderSpacingMetrics(17, 'standard')).toEqual({
      lineHeight: 29,
      paragraphGap: 18,
      lineHeightRatio: 1.68,
    });
    expect(resolveReaderSpacingMetrics(17, 'relaxed')).toEqual({
      lineHeight: 32,
      paragraphGap: 24,
      lineHeightRatio: 1.88,
    });
  });

  it('非法档位回落 standard，非法字号回落 17', () => {
    const standard = resolveReaderSpacingMetrics(17, 'standard');
    expect(resolveReaderSpacingMetrics(17, 'huge' as ReaderSpacingPreset)).toEqual(standard);
    expect(resolveReaderSpacingMetrics(Number.NaN, 'standard')).toEqual(standard);
    expect(resolveReaderSpacingMetrics(0, 'standard')).toEqual(standard);
    expect(resolveReaderSpacingMetrics(-3, 'standard')).toEqual(standard);
    expect(resolveReaderSpacingMetrics(Number.POSITIVE_INFINITY, 'standard')).toEqual(standard);
    expect(Object.keys(READER_SPACING_CONFIG)).toEqual(['compact', 'standard', 'relaxed']);
  });
});

describe('classifyChapterParagraphs', () => {
  it('首段重复章名（《掌控谈话》样本）在单段章多段时隐藏', () => {
    const result = classifyChapterParagraphs('掌控谈话', ['掌控谈话', '第一段正文。', '第二段正文。']);
    expect(result[0]).toEqual({
      index: 0,
      role: 'duplicate_chapter_title',
      hidden: true,
      canIndent: false,
      alignRight: false,
      secondaryInk: false,
    });
    expect(result[1]?.role).toBe('body');
    expect(result[1]?.hidden).toBe(false);
  });

  it('单段章不隐藏；evidenceParagraphIndex === 0 时强制显示', () => {
    const single = classifyChapterParagraphs('序言', ['序言']);
    expect(single[0]?.role).toBe('body');
    expect(single[0]?.hidden).toBe(false);
    expect(single[0]?.canIndent).toBe(true);

    const forced = classifyChapterParagraphs('序言', ['序言', '正文。'], {
      evidenceParagraphIndex: 0,
    });
    expect(forced[0]?.role).toBe('body');
    expect(forced[0]?.hidden).toBe(false);

    const normal = classifyChapterParagraphs('序言', ['序言', '正文。'], {
      evidenceParagraphIndex: 1,
    });
    expect(normal[0]?.role).toBe('duplicate_chapter_title');
    expect(normal[0]?.hidden).toBe(true);
  });

  it('空段与空白开头段不可缩进', () => {
    const result = classifyChapterParagraphs('章', ['', '   ', '\u3000\u3000已缩进正文', '普通正文。']);
    expect(result[0]).toMatchObject({ role: 'body', hidden: false, canIndent: false });
    expect(result[1]).toMatchObject({ role: 'body', hidden: false, canIndent: false });
    expect(result[2]).toMatchObject({ role: 'body', hidden: false, canIndent: false });
    expect(result[3]).toMatchObject({ role: 'body', hidden: false, canIndent: true });
  });

  it('结构标题只匹配高置信白名单，且含句末标点即降级', () => {
    const result = classifyChapterParagraphs('外', [
      '第一章 起点',
      '一、总则',
      '第一章 起点。',
      '一、这是一个刻意写得很长很长超过二十个字的总则条目内容。',
    ]);
    expect(result[0]).toMatchObject({
      role: 'structural_heading',
      hidden: false,
      canIndent: false,
      alignRight: false,
    });
    expect(result[1]?.role).toBe('structural_heading');
    expect(result[2]?.role).toBe('body');
    expect(result[3]?.role).toBe('body');
  });

  it('短署名右对齐且次要墨色；带句号或超长保持正文', () => {
    const result = classifyChapterParagraphs('外', [
      '——萧伯纳',
      '——个人愿景的原则',
      '——这是很长的一段话用来验证粘连正文，不会因为破折号开头就被右对齐成署名，且它已经超过二十四个码点。',
      '——带句号的署名。',
    ]);
    expect(result[0]).toMatchObject({
      role: 'quote_attribution',
      hidden: false,
      canIndent: false,
      alignRight: true,
      secondaryInk: true,
    });
    expect(result[1]?.role).toBe('quote_attribution');
    expect(result[2]).toMatchObject({
      role: 'body',
      alignRight: false,
      secondaryInk: false,
      canIndent: true,
    });
    expect(result[3]?.role).toBe('body');
  });

  it('列表项仅匹配项目符号或短编号，超长降级为正文', () => {
    const longItem = `1、${'很长的列表内容'.repeat(20)}`;
    const result = classifyChapterParagraphs('外', [
      '• 列表项',
      '① 圈号列表项',
      '1、编号列表项',
      '（2）括号编号项',
      '(3) 半角括号编号项',
      longItem,
    ]);
    for (let index = 0; index < 5; index += 1) {
      expect(result[index]).toMatchObject({
        role: 'list_item',
        hidden: false,
        canIndent: false,
        alignRight: false,
        secondaryInk: false,
      });
    }
    expect(result[5]?.role).toBe('body');
  });

  it('无标点短词与长编号段保持 body（《反对本本主义》《论持久战》样本）', () => {
    const longNumbered =
      '1、中国会亡吗？不会亡，最后胜利是中国的。中国能够速胜吗？不能速胜，抗日战争是持久战，' +
      '需要经过战略防御、战略相持、战略反攻三个阶段，动员全民族一切力量争取最后胜利，' +
      '坚持统一战线，坚持持久战，坚持进步，反对妥协、反对分裂、反对倒退，' +
      '把战争引向胜利之途，这是全国人民的共同任务，也是每一个中国人的责任所在。';
    expect([...longNumbered].length).toBeGreaterThan(120);
    const result = classifyChapterParagraphs('反对本本主义', [
      '没有调查，没有发言权',
      longNumbered,
    ]);
    expect(result[0]).toMatchObject({ role: 'body', alignRight: false, hidden: false });
    expect(result[1]).toMatchObject({ role: 'body', alignRight: false, hidden: false });
  });

  it('重复章名优先级最高（即使文本同时像结构标题）', () => {
    const result = classifyChapterParagraphs('第一章\u3000起点', ['第一章 起点', '正文。']);
    expect(result[0]?.role).toBe('duplicate_chapter_title');
    expect(result[0]?.hidden).toBe(true);
  });
});

describe('排版辅助纯函数', () => {
  it('shouldIndentParagraph：需同时满足开启缩进、可缩进且未隐藏', () => {
    const [body] = classifyChapterParagraphs('章', ['正文。']);
    const [hidden] = classifyChapterParagraphs('章', ['章', '正文。']);
    expect(body).toBeDefined();
    expect(hidden).toBeDefined();
    if (body === undefined || hidden === undefined) return;
    expect(shouldIndentParagraph(body, true)).toBe(true);
    expect(shouldIndentParagraph(body, false)).toBe(false);
    expect(shouldIndentParagraph(hidden, true)).toBe(false);
  });

  it('formatParagraphDisplayText：缩进时前置两个全角空格', () => {
    expect(READER_FIRST_LINE_INDENT).toBe('\u3000\u3000');
    expect(formatParagraphDisplayText('正文', true)).toBe('\u3000\u3000正文');
    expect(formatParagraphDisplayText('正文', false)).toBe('正文');
  });

  it('findScrollSlotForParagraphIndex：命中、回退最后、空列表 -1 与非法目标', () => {
    const items = [{ index: 0 }, { index: 3 }, { index: 5 }];
    expect(findScrollSlotForParagraphIndex(items, 0)).toBe(0);
    expect(findScrollSlotForParagraphIndex(items, 4)).toBe(2);
    expect(findScrollSlotForParagraphIndex(items, 5)).toBe(2);
    expect(findScrollSlotForParagraphIndex(items, 99)).toBe(2);
    expect(findScrollSlotForParagraphIndex([], 1)).toBe(-1);
    expect(findScrollSlotForParagraphIndex(items, Number.NaN)).toBe(-1);
    expect(findScrollSlotForParagraphIndex(items, Number.POSITIVE_INFINITY)).toBe(-1);
    expect(findScrollSlotForParagraphIndex(items, -5)).toBe(0);
  });
});

describe('hasSfntGlyphForCodePoint', () => {
  it('三套内置真实 TTF 均覆盖 U+3000 表意空格', () => {
    for (const fontPath of BUILTIN_FONT_PATHS) {
      const bytes = readFontBytes(fontPath);
      expect(hasSfntGlyphForCodePoint(bytes, 0x3000), fontPath).toBe(true);
      expect(hasSfntGlyphForCodePoint(bytes, 0x4e2d), fontPath).toBe(true);
    }
  });

  it('Format 4 仅含 U+4E2D 时对 0x3000 返回 false（含 idRangeOffset 寻址路径）', () => {
    const viaDelta = buildSfntWithCmap(buildFormat4Cmap(0x4e2d));
    expect(hasSfntGlyphForCodePoint(viaDelta, 0x4e2d)).toBe(true);
    expect(hasSfntGlyphForCodePoint(viaDelta, 0x3000)).toBe(false);

    const viaArray = buildSfntWithCmap(buildFormat4Cmap(0x4e2d, { useGlyphArray: true }));
    expect(hasSfntGlyphForCodePoint(viaArray, 0x4e2d)).toBe(true);
    expect(hasSfntGlyphForCodePoint(viaArray, 0x3000)).toBe(false);
  });

  it('Format 12 仅含 U+4E2D 时对 0x3000 返回 false，并对补充平面生效', () => {
    const bytes = buildSfntWithCmap(buildFormat12Cmap(0x1f600, 3));
    expect(hasSfntGlyphForCodePoint(bytes, 0x1f600)).toBe(true);
    expect(hasSfntGlyphForCodePoint(bytes, 0x3000)).toBe(false);
  });

  it('只含 Mac 平台（platformID=1）记录时不采信', () => {
    const bytes = buildSfntWithCmap(buildFormat4Cmap(0x4e2d, { platformId: 1 }));
    expect(hasSfntGlyphForCodePoint(bytes, 0x4e2d)).toBe(false);
  });

  it('空 cmap / 垃圾字节 / 越界输入不抛异常并返回 false', () => {
    const emptyCmap = new Uint8Array(4);
    const emptyBytes = buildSfntWithCmap(emptyCmap);
    expect(hasSfntGlyphForCodePoint(emptyBytes, 0x3000)).toBe(false);
    expect(hasSfntGlyphForCodePoint(new Uint8Array(0), 0x3000)).toBe(false);
    expect(hasSfntGlyphForCodePoint(new Uint8Array([1, 2, 3, 4, 5]), 0x3000)).toBe(false);
    const garbage = new Uint8Array(64).fill(0xff);
    expect(hasSfntGlyphForCodePoint(garbage, 0x3000)).toBe(false);
    const truncated = readFontBytes(BUILTIN_FONT_PATHS[0] ?? '').slice(0, 64);
    expect(hasSfntGlyphForCodePoint(truncated, 0x3000)).toBe(false);
    const real = readFontBytes(BUILTIN_FONT_PATHS[0] ?? '');
    expect(hasSfntGlyphForCodePoint(real, -1)).toBe(false);
    expect(hasSfntGlyphForCodePoint(real, 0x110000)).toBe(false);
    expect(hasSfntGlyphForCodePoint(real, Number.NaN)).toBe(false);
  });
});

describe('probeSfntGlyphFromReader', () => {
  it('真实内置 TTF：仅按需读取头 + 表目录 + cmap 即可判定字形覆盖，累计读取量远小于文件', async () => {
    for (const fontPath of BUILTIN_FONT_PATHS) {
      const bytes = readFontBytes(fontPath);
      const { directoryEnd, cmapOffset, cmapLength } = locateCmapLayout(bytes);
      for (const codePoint of [0x3000, 0x4e2d]) {
        const probe = makeRecordingProbe(bytes);
        expect(await probeSfntGlyphFromReader(probe, codePoint), fontPath).toBe(true);
        expect(probe.reads).toEqual([
          { offset: 0, length: 12 },
          { offset: 12, length: directoryEnd - 12 },
          { offset: cmapOffset, length: cmapLength },
        ]);
        const allowedRanges = [
          { start: 0, end: 12 },
          { start: 12, end: directoryEnd },
          { start: cmapOffset, end: cmapOffset + cmapLength },
        ];
        for (const { offset, length } of probe.reads) {
          const end = offset + length;
          const withinAllowed = allowedRanges.some(
            (range) => offset >= range.start && end <= range.end,
          );
          expect(withinAllowed, `${fontPath} offset=${offset} length=${length}`).toBe(true);
        }
        const totalReadBytes = probe.reads.reduce((sum, record) => sum + record.length, 0);
        expect(totalReadBytes).toBeLessThan(bytes.byteLength);
        expect(totalReadBytes).toBeLessThan(bytes.byteLength / 4);
        expect(totalReadBytes).toBeLessThan(2 * 1024 * 1024);
      }
    }
  });

  it('合成 Format 4 / Format 12 cmap 的判定与 hasSfntGlyphForCodePoint 一致', async () => {
    const format4 = buildSfntWithCmap(buildFormat4Cmap(0x4e2d));
    expect(await probeSfntGlyphFromReader(makeRecordingProbe(format4), 0x4e2d)).toBe(true);
    expect(await probeSfntGlyphFromReader(makeRecordingProbe(format4), 0x3000)).toBe(false);
    expect(hasSfntGlyphForCodePoint(format4, 0x4e2d)).toBe(true);

    const format4Array = buildSfntWithCmap(buildFormat4Cmap(0x4e2d, { useGlyphArray: true }));
    expect(await probeSfntGlyphFromReader(makeRecordingProbe(format4Array), 0x4e2d)).toBe(true);
    expect(await probeSfntGlyphFromReader(makeRecordingProbe(format4Array), 0x3000)).toBe(false);

    const format12 = buildSfntWithCmap(buildFormat12Cmap(0x1f600, 3));
    expect(await probeSfntGlyphFromReader(makeRecordingProbe(format12), 0x1f600)).toBe(true);
    expect(await probeSfntGlyphFromReader(makeRecordingProbe(format12), 0x3000)).toBe(false);
    expect(hasSfntGlyphForCodePoint(format12, 0x1f600)).toBe(true);

    const macOnly = buildSfntWithCmap(buildFormat4Cmap(0x4e2d, { platformId: 1 }));
    expect(await probeSfntGlyphFromReader(makeRecordingProbe(macOnly), 0x4e2d)).toBe(false);
    expect(hasSfntGlyphForCodePoint(macOnly, 0x4e2d)).toBe(false);
  });

  it('非法码点 / 非法 size / 非法魔数 / 缺少 cmap 时返回 false 且不读取文件', async () => {
    const bytes = buildSfntWithCmap(buildFormat4Cmap(0x4e2d));
    for (const codePoint of [-1, 0x110000, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      const probe = makeRecordingProbe(bytes);
      expect(await probeSfntGlyphFromReader(probe, codePoint)).toBe(false);
      expect(probe.reads).toEqual([]);
    }
    for (const size of [0, 11, -1, Number.NaN, 1.5, MAX_READER_FONT_BYTES + 1]) {
      const probe = makeRecordingProbe(bytes, size);
      expect(await probeSfntGlyphFromReader(probe, 0x4e2d)).toBe(false);
      expect(probe.reads).toEqual([]);
    }
    for (const magic of [0x74746366, 0x774f4646, 0x774f4632, 0xdeadbeef]) {
      const malformed = new Uint8Array(bytes);
      writeU32(malformed, 0, magic);
      const probe = makeRecordingProbe(malformed);
      expect(await probeSfntGlyphFromReader(probe, 0x4e2d)).toBe(false);
      expect(probe.reads).toEqual([{ offset: 0, length: 12 }]);
    }
    const noCmap = new Uint8Array(44);
    writeU32(noCmap, 0, 0x00010000);
    writeU16(noCmap, 4, 1);
    writeTag(noCmap, 12, 'head');
    writeU32(noCmap, 12 + 8, 28);
    writeU32(noCmap, 12 + 12, 4);
    expect(await probeSfntGlyphFromReader(makeRecordingProbe(noCmap), 0x4e2d)).toBe(false);
  });

  it('cmap 落在表目录内 / 长度不足 4 / 超出文件 / 超过 4 MiB 时在读取 cmap 前拒绝', async () => {
    const cases = [
      { label: 'offset 落在表目录内', cmapOffset: 43, cmapLength: 8, size: 1000 },
      { label: 'length < 4', cmapOffset: 44, cmapLength: 3, size: 1000 },
      { label: 'offset + length 超出 size', cmapOffset: 44, cmapLength: 8, size: 51 },
      { label: 'uint32 大偏移', cmapOffset: 0xfffffff0, cmapLength: 8, size: 1000 },
    ];
    for (const { label, cmapOffset, cmapLength, size } of cases) {
      const probe = makeRecordingProbe(buildSfntDirectoryOnly(cmapOffset, cmapLength), size);
      expect(await probeSfntGlyphFromReader(probe, 0x3000), label).toBe(false);
      expect(probe.reads, label).toEqual([
        { offset: 0, length: 12 },
        { offset: 12, length: 32 },
      ]);
    }

    const cmapLength = 4 * 1024 * 1024 + 1;
    const directory = buildSfntDirectoryOnly(44, cmapLength);
    const probe = makeRecordingProbe(directory, 44 + cmapLength);
    expect(await probeSfntGlyphFromReader(probe, 0x3000)).toBe(false);
    expect(probe.reads).toEqual([
      { offset: 0, length: 12 },
      { offset: 12, length: 32 },
    ]);
  });

  it('文件头 / 表目录 / cmap 短读时安全返回 false', async () => {
    const bytes = readFontBytes(BUILTIN_FONT_PATHS[0] ?? '');
    const { directoryEnd, cmapOffset, cmapLength } = locateCmapLayout(bytes);

    const shortHeader = makeRecordingProbe(bytes.subarray(0, 8), 100);
    expect(await probeSfntGlyphFromReader(shortHeader, 0x3000)).toBe(false);
    expect(shortHeader.reads).toEqual([{ offset: 0, length: 12 }]);

    const shortDirectory = makeRecordingProbe(bytes.subarray(0, 12), bytes.byteLength);
    expect(await probeSfntGlyphFromReader(shortDirectory, 0x3000)).toBe(false);

    const sizeShorterThanDirectory = makeRecordingProbe(bytes, directoryEnd - 1);
    expect(await probeSfntGlyphFromReader(sizeShorterThanDirectory, 0x3000)).toBe(false);
    expect(sizeShorterThanDirectory.reads).toEqual([{ offset: 0, length: 12 }]);

    const shortCmap = makeRecordingProbe(
      bytes.subarray(0, cmapOffset + cmapLength - 2),
      bytes.byteLength,
    );
    expect(await probeSfntGlyphFromReader(shortCmap, 0x3000)).toBe(false);
    expect(shortCmap.reads).toEqual([
      { offset: 0, length: 12 },
      { offset: 12, length: directoryEnd - 12 },
      { offset: cmapOffset, length: cmapLength },
    ]);
  });

  it('read 抛错时返回 false 而不抛出异常', async () => {
    const alwaysThrowing: SfntFontProbe = {
      size: 1024,
      async read(): Promise<Uint8Array> {
        throw new Error('disk failure');
      },
    };
    await expect(probeSfntGlyphFromReader(alwaysThrowing, 0x3000)).resolves.toBe(false);

    const bytes = buildSfntWithCmap(buildFormat4Cmap(0x4e2d));
    let readCalls = 0;
    const failsAfterFirst: SfntFontProbe = {
      size: bytes.byteLength,
      async read(offset: number, length: number): Promise<Uint8Array> {
        readCalls += 1;
        if (readCalls > 1) throw new Error('io error');
        return bytes.subarray(offset, offset + length);
      },
    };
    await expect(probeSfntGlyphFromReader(failsAfterFirst, 0x4e2d)).resolves.toBe(false);
    expect(readCalls).toBe(2);

    let cmapCalls = 0;
    const failsOnCmap: SfntFontProbe = {
      size: bytes.byteLength,
      async read(offset: number, length: number): Promise<Uint8Array> {
        cmapCalls += 1;
        if (cmapCalls === 3) throw new Error('io error');
        return bytes.subarray(offset, offset + length);
      },
    };
    await expect(probeSfntGlyphFromReader(failsOnCmap, 0x4e2d)).resolves.toBe(false);
    expect(cmapCalls).toBe(3);
  });
});
