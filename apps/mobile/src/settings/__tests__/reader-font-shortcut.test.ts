/**
 * T-VAN-387-B2 P1-7：设置页「外观与深浅色」4 款正文字体直切与热同步接线。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { READER_FONT_AA_HINT, describeReaderFontFamily } from '../view-model';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('describeReaderFontFamily / READER_FONT_AA_HINT', () => {
  it('内置四档返回中文标签，自定义字体诚实标明当前使用自定义字体，脏值回落系统', () => {
    expect(describeReaderFontFamily('system')).toBe('系统');
    expect(describeReaderFontFamily('song')).toBe('宋体');
    expect(describeReaderFontFamily('kai')).toBe('楷体');
    expect(describeReaderFontFamily('fangsong')).toBe('仿宋');
    expect(describeReaderFontFamily('custom:c303d550-953a-42bc-9813-eb4b8048a339')).toBe(
      '当前使用自定义字体',
    );
    expect(describeReaderFontFamily('')).toBe('系统');
    expect(describeReaderFontFamily('unknown-pack')).toBe('系统');
  });

  it('底部轻提示文案逐字匹配', () => {
    expect(READER_FONT_AA_HINT).toBe(
      '导入更多自定义字体或调节字号，可在阅读器右上「Aa」面板中设置。',
    );
  });
});

describe('SettingsOverlay 阅读正文字体直切（M05 串行提交与失败回滚）', () => {
  const source = readSource('../SettingsOverlay.tsx');
  const appSource = readSource('../../../app/index.tsx');
  const fontsSource = readSource('../../reader/reader-fonts.ts');

  it('props 新增 onReaderFontFamilyChanged（三态结果）并以 READER_FONT_OPTIONS 渲染 4 枚 Chip', () => {
    expect(source).toContain('readonly onReaderFontFamilyChanged?: (');
    expect(source).toContain('family: ReaderFontFamily,');
    expect(source).toContain('ReaderFontApplyResult');
    expect(source).toContain('Promise<void | boolean | ReaderFontApplyResult>;');
    expect(source).toContain('onReaderFontFamilyChanged,');
    expect(source).toContain('READER_FONT_OPTIONS');
    expect(source).toContain('READER_FONT_OPTIONS.map((option) => (');
    expect(source).toContain('阅读正文字体');
    expect(source).toContain('<Hairline />');
  });

  it('点选经 commitReaderFontSelection 串行落库并等待阅读器结果；未就绪禁用 + 失败回滚 + 自定义字体不覆盖', () => {
    expect(source).toContain('commitReaderFontSelection({');
    expect(source).toContain('driver,');
    expect(source).toContain('next,');
    expect(source).toContain('confirmedFamily,');
    expect(source).toContain('applyToReader: (family) => onReaderFontFamilyChanged?.(family),');
    expect(source).toContain('readerFontHydrated');
    expect(source).toContain('confirmedReaderFontRef');
    expect(source).toContain('readerFontConfirmedKnownRef');
    expect(source).toContain('readerFontConfirmedKnownRef.current = true');
    expect(source).toContain('readerFontConfirmedKnownRef.current = false');
    expect(source).toContain('const latestPrefs = await getReaderPreferences(driver);');
    expect(source).toContain('readerFontRequestIdRef');
    expect(source).toContain(
      'const readerFontReady = driverReady && readerFontHydrated && driver !== null;',
    );
    expect(source).toContain('readerFontReady\n                          ? () => {');
    expect(source).toContain("result.reason === 'load'");
    expect(source).toContain('setReaderFontFamily(confirmedReaderFontRef.current);');
    expect(source).toContain("readerFontFamily.startsWith('custom:')");
    expect(source).toContain('describeReaderFontFamily(readerFontFamily)');
    expect(source).toContain('READER_FONT_AA_HINT');
    expect(source).toContain('不点选内置字体将保留原选择');
    expect(fontsSource).toContain('export function saveReaderFontPreference(');
    expect(fontsSource).toContain('writeReaderFont(driver, () => saveReaderPreferences(driver, { fontFamily }))');
    expect(fontsSource).toContain('async function loadBundledFont(');
    expect(fontsSource).toContain('await Font.loadAsync({ [family]: asset });');
  });

  it('宿主把字体变化热同步给已打开阅读器并返回三态结果', () => {
    expect(appSource).toContain('onReaderFontFamilyChanged={(family) => {');
    expect(appSource).toContain("return Promise.resolve('applied');");
    expect(appSource).toContain('return readerRef.current.syncBodyFont(family);');
  });

  it('M05-R2-03 初始读库与切字前补读均失败时中止提交，不带未确认默认 system 进入 commit 或失败回滚', () => {
    // 初始读库失败：确认基准未知，绝不把默认 system 当作真实库值。
    expect(source).toContain('readerFontConfirmedKnownRef.current = false;');
    // 切字前补读仍失败：当前请求仍有效且已挂载时恢复选中态、提示并立即 return。
    const rereadStart = source.indexOf(
      'const latestPrefs = await getReaderPreferences(driver);',
    );
    expect(rereadStart).toBeGreaterThan(-1);
    const commitCallIndex = source.indexOf(
      'const result = await commitReaderFontSelection({',
      rereadStart,
    );
    expect(commitCallIndex).toBeGreaterThan(rereadStart);
    const rereadCatchBlock = source.slice(rereadStart, commitCallIndex);
    expect(rereadCatchBlock).toContain(
      '// 补读仍失败：绝不能带着未确认的默认 system 进入提交与失败回滚。',
    );
    expect(rereadCatchBlock).toContain(
      'if (readerFontRequestIdRef.current === requestId && mountedRef.current) {',
    );
    expect(rereadCatchBlock).toContain('setReaderFontFamily(confirmedReaderFontRef.current);');
    expect(rereadCatchBlock).toContain(
      "showPillToast({ message: '字体偏好暂时无法保存，稍后再试一次', kind: 'poke' });",
    );
    expect(rereadCatchBlock).toContain('return;');
    expect(rereadCatchBlock).not.toContain('commitReaderFontSelection');

    // 失败回滚同步 result.fontFamily（真实 effectiveConfirmedFamily），不回落旧 ref。
    const resultHandlingEnd = source.indexOf('const handleSaveAi = useCallback(', commitCallIndex);
    expect(resultHandlingEnd).toBeGreaterThan(commitCallIndex);
    const resultHandling = source.slice(commitCallIndex, resultHandlingEnd);
    expect(resultHandling).toContain('confirmedReaderFontRef.current = result.fontFamily;');
    expect(resultHandling).toContain('setReaderFontFamily(result.fontFamily);');
    expect(resultHandling).not.toContain('setReaderFontFamily(confirmedReaderFontRef.current);');
  });
});
