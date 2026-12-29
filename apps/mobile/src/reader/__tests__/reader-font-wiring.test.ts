import { readFileSync, statSync } from 'node:fs';
import { URL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

const overlayPath = '../BookReaderOverlay.tsx';
const overlay = source(overlayPath);
const fonts = source('../reader-fonts.ts');
const layout = source('../../../app/_layout.tsx');
const assets = '../../../assets/fonts/';

function allNodes(node: ts.Node): ts.Node[] {
  return [node, ...node.getChildren().flatMap(allNodes)];
}

function tagName(node: ts.Node): string | undefined {
  if (ts.isJsxElement(node)) return node.openingElement.tagName.getText();
  if (ts.isJsxSelfClosingElement(node)) return node.tagName.getText();
  return undefined;
}

function functionDeclaration(name: string): ts.FunctionDeclaration {
  const parsed = ts.createSourceFile(overlayPath, overlay, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = parsed.statements.find(
    (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  if (!found) throw new Error(`缺少 ${name}`);
  return found;
}

function hasPressableAncestor(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (tagName(current) === 'Pressable') return true;
  }
  return false;
}

/** 手写解析 SFNT `name` 表，取 platformID=3 / encodingID=1 / languageID=0x409 的指定 nameID（UTF-16BE）。 */
function readNameRecord(fontRelativePath: string, wantedNameId: number): string | undefined {
  const bytes = new Uint8Array(readFileSync(new URL(fontRelativePath, import.meta.url)));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = view.getUint16(4);
  let nameTableOffset = -1;
  for (let i = 0; i < numTables; i += 1) {
    const record = 12 + i * 16;
    if (view.getUint32(record) === 0x6e616d65 /* 'name' */) {
      nameTableOffset = view.getUint32(record + 8);
      break;
    }
  }
  if (nameTableOffset < 0) return undefined;

  const count = view.getUint16(nameTableOffset + 2);
  const stringOffset = view.getUint16(nameTableOffset + 4);
  for (let i = 0; i < count; i += 1) {
    const record = nameTableOffset + 6 + i * 12;
    const platformID = view.getUint16(record);
    const encodingID = view.getUint16(record + 2);
    const languageID = view.getUint16(record + 4);
    const nameID = view.getUint16(record + 6);
    const length = view.getUint16(record + 8);
    const offset = view.getUint16(record + 10);
    if (nameID !== wantedNameId || platformID !== 3 || encodingID !== 1 || languageID !== 0x409) {
      continue;
    }
    const start = nameTableOffset + stringOffset + offset;
    let text = '';
    for (let j = 0; j < length; j += 2) {
      text += String.fromCharCode(view.getUint16(start + j));
    }
    return text;
  }
  return undefined;
}

describe('阅读器正文字体接线', () => {
  it('只有正文段落接收字体档位，章节标题与 UI 排印仍走原封装', () => {
    expect(overlay.match(/<ReaderBodyText\b/g)).toHaveLength(1);
    expect(overlay).toMatch(/<ReaderBodyText\s+family=\{selectedBodyFont\}[\s\S]*?>\s*\{item\.text\}/);
    expect(overlay).toMatch(/<SerifText[\s\S]*?>\s*\{chapter\?\.title[\s\S]*?<\/SerifText>/);
    expect(overlay).toMatch(/<SansText[\s\S]*?>\s*原书依据\s*<\/SansText>/);
    const typography = source('../../theme/Typography.tsx');
    expect(typography).toContain('style={[variant === undefined ? null : serifVariantStyles[variant], style, SERIF_LOCK]}');
    expect(typography).toContain('style={[variant === undefined ? null : sansVariantStyles[variant], style]}');
    expect(typography).not.toMatch(/ReaderBodyText|reader-fonts|GlintReader/);
  });

  it('查阅模式沿用正文档位，同时隐藏 Aa 入口', () => {
    const renderParagraph = overlay.slice(overlay.indexOf('const renderParagraph'), overlay.indexOf('const header = useMemo'));
    expect(renderParagraph).toMatch(/family=\{selectedBodyFont\}[\s\S]*if \(isPreview\)/);
    expect(overlay).toMatch(/\{isPreview \? null : \(\s*<>\s*<ReaderTextKey[\s\S]*?label="Aa"/);
  });

  it('Aa 接通正文字体区与滚动，选择和删除是平行触控入口', () => {
    expect(overlay).toMatch(/label="Aa"[\s\S]*?togglePanel\('appearance'\)/);
    expect(overlay).toMatch(/panel === 'appearance'[\s\S]*?scrollable[\s\S]*?正文字号[\s\S]*?panelHairlineInner[\s\S]*?<ReaderFontControls[\s\S]*?从头重读/);
    const controls = functionDeclaration('ReaderFontControls');
    expect(controls.getText()).toContain('正文字体');
    expect(controls.getText()).toContain('+ 导入字体');
    const customPair = allNodes(controls).find((node) =>
      ts.isJsxElement(node) && tagName(node) === 'View' && node.openingElement.getText().includes('styles.customFontPair'),
    );
    if (customPair === undefined || !ts.isJsxElement(customPair)) throw new Error('缺少自定义字体胶囊组');
    expect(customPair.children.map(tagName).filter(Boolean)).toEqual(['ReaderFontPill', 'Pressable']);
    for (const component of [controls, functionDeclaration('ReaderFontPill')]) {
      const buttons = allNodes(component).filter((node) => tagName(node) === 'Pressable');
      expect(buttons).toHaveLength(1);
      expect(buttons.some(hasPressableAncestor)).toBe(false);
    }
    expect(overlay).toMatch(/const TOUCH = 48\b/);
    expect(overlay).toMatch(/bodyFontPill: \{\s*minWidth: TOUCH,\s*minHeight: TOUCH/);
    expect(overlay).toMatch(/deleteBodyFont: \{\s*width: TOUCH,\s*height: TOUCH/);
  });

  it.each(['GlintReaderKai-Regular.ttf', 'GlintReaderFangSong-Regular.ttf'])('离线资源 %s 存在且只按需加载', (asset) => {
    const size = statSync(new URL(`${assets}${asset}`, import.meta.url)).size;
    expect(size).toBeGreaterThan(0);
    // 仿宋新产物为 4,506,212 字节（旧上限 4,500,000 已不适用）；
    // 上限与构建脚本 SIZE_HARD_MAX = 4_950_000 对齐，check-arch 的 5,000,000 上限不放宽。
    expect(size).toBeLessThanOrEqual(4_950_000);
    expect(fonts).toContain(`require('../../assets/fonts/${asset}')`);
    expect(fonts).toMatch(/async function loadBundledFont[\s\S]*?Font\.loadAsync\(\{ \[family\]: asset \}\)/);
    expect(layout).not.toContain(asset);
    expect(layout).not.toMatch(/GlintReaderKaiRegular|GlintReaderFangSongRegular/);
    expect(layout).toContain('[SERIF_FONT_FAMILY]: GlintSerifSC');
  });

  it('仿宋 TTF nameID=13 同时携带 LXGW/Klee 版权与 RFN 头、补字声明及 OFL 1.1', () => {
    const license = readNameRecord(`${assets}GlintReaderFangSong-Regular.ttf`, 13);
    expect(license).toBeDefined();
    expect(license).toContain('Copyright 2021-2026 LXGW');
    expect(license).toContain('Copyright 2020 The Klee Project Authors');
    expect(license).toContain('Reserved Font Name');
    expect(license).toContain('LXGW WenKai 版权与 RFN 声明（补字来源）');
    expect(license).toContain('补字来源声明');
    expect(license).toContain('LXGW WenKai');
    expect(license).toContain('共 19 个码点');
    expect(license).toContain('U+2460');
    expect(license).toContain('SIL OPEN FONT LICENSE');
  });
});
