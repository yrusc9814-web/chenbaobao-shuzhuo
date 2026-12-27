/**
 * P2-A：阅读器纸色恢复「跟随全局外观（follow_app）」闭环接线守护与行为推演测试。
 */
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  resolveEffectiveReaderPaperTheme,
  resolvePaperThemeOnAppDarkChange,
} from '../reader-state';

const overlayPath = '../BookReaderOverlay.tsx';
const overlay = readFileSync(new URL(overlayPath, import.meta.url), 'utf8');
const sf = ts.createSourceFile(
  overlayPath,
  overlay,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

function allNodes(root: ts.Node): ts.Node[] {
  const result: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    result.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return result;
}

function initializer(name: string): string {
  const found = allNodes(sf).find(
    (node) =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(sf) === name &&
      node.initializer !== undefined,
  );
  if (found === undefined || !ts.isVariableDeclaration(found) || found.initializer === undefined) {
    throw new Error(`缺少 ${name}`);
  }
  return found.initializer.getText(sf);
}

describe('P2-A：Aa 面板「跟随外观」UI 接线', () => {
  it('初始化 followAppPaperTheme 与 hasPersistedPaperTheme 严格对齐', () => {
    expect(overlay).toMatch(
      /const \[followAppPaperTheme, setFollowAppPaperTheme\] = useState<boolean>\(\s*!initialHasManualPaperOverride,\s*\);/,
    );
  });

  it('手动点选具体纸色时解除跟随并持久化 manual', () => {
    const fn = initializer('switchPaper');
    expect(fn).toContain('hasManualPaperOverrideRef.current = true;');
    expect(fn).toContain('autoAppliedNightRef.current = false;');
    expect(fn).toContain('setFollowAppPaperTheme(false);');
    expect(fn).toContain('applyPaperTheme(nextKey, { persist: true, animate: true });');
  });

  it('点击「跟随外观」恢复 follow_app、清理覆盖、同步纸色与 StatusBar，并在落库失败后保留重试', () => {
    expect(overlay).toContain('const followAppPersistPendingRef = useRef(false);');
    const switchFn = initializer('switchPaper');
    expect(switchFn).toContain('followAppPersistPendingRef.current = false;');
    const fn = initializer('restoreFollowAppPaper');
    expect(fn).toMatch(/resolveEffectiveReaderPaperTheme\(\{\s*savedPaperTheme: 'white',\s*hasManualPaperOverride: false,\s*isAppDark,\s*\}\)/);
    expect(fn).toContain('!followAppPersistPendingRef.current');
    expect(fn).toContain('hasManualPaperOverrideRef.current = false;');
    expect(fn).toContain("autoAppliedNightRef.current = isAppDark && nextKey === 'night';");
    expect(fn).toContain('setFollowAppPaperTheme(true);');
    expect(fn).toContain('followAppPersistPendingRef.current = true;');
    expect(fn).toContain("saveReaderPaperThemeMode(driver, 'follow_app')");
    expect(fn).toContain('followAppPersistPendingRef.current = false;');
    expect(fn).toContain('applyPaperTheme(nextKey, { persist: false, animate: true });');
  });

  it('全局深浅色切换在 follow_app 模式下回退 white（不被旧 session warm/night 污染）', () => {
    expect(overlay).toMatch(
      /fallbackPaperTheme: hasManualPaperOverrideRef\.current\s*\?\s*session\.preferences\.paperTheme\s*:\s*'white',/,
    );
  });

  it('「跟随外观」胶囊样式遵守主题 token、恒定描边、无硬编码颜色与无裸 fontFamily', () => {
    const appearance = overlay.slice(
      overlay.indexOf("panel === 'appearance' ? ("),
      overlay.indexOf("panel === 'paragraph' && paragraphTarget"),
    );
    expect(appearance).toContain('onPress={restoreFollowAppPaper}');
    expect(appearance).toContain('accessibilityState={{ selected: followAppPaperTheme }}');
    expect(appearance).toContain('跟随外观');
    const pillStyle = overlay.slice(
      overlay.indexOf('followAppPill: {'),
      overlay.indexOf('paperRow: {'),
    );
    expect(pillStyle).toContain('borderWidth: 1');
    expect(pillStyle).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    expect(pillStyle).not.toMatch(/fontFamily/);
  });
});

describe('P2-A：手动锁定 -> 恢复跟随 -> 切换全局明暗 -> 重进阅读器闭环', () => {
  it('手动锁定暖米后恢复 follow_app，深切浅与重进阅读器均正确跟随全局明暗', () => {
    // 1. 用户在浅色下打开阅读器，初始为 follow_app -> white。
    expect(
      resolveEffectiveReaderPaperTheme({
        savedPaperTheme: 'white',
        hasManualPaperOverride: false,
        isAppDark: false,
      }),
    ).toBe('white');

    // 2. 用户手动选暖米，切换全局为深色时仍保持暖米。
    expect(
      resolvePaperThemeOnAppDarkChange({
        currentPaperTheme: 'warm',
        fallbackPaperTheme: 'warm',
        hasManualPaperOverride: true,
        autoAppliedNight: false,
        prevIsDark: false,
        nextIsDark: true,
      }),
    ).toBe('warm');

    // 3. 用户点击「跟随外观」：深色下立刻解析为 night。
    const restoredInDark = resolveEffectiveReaderPaperTheme({
      savedPaperTheme: 'white',
      hasManualPaperOverride: false,
      isAppDark: true,
    });
    expect(restoredInDark).toBe('night');

    // 4. 在不重启阅读器的情况下全局深色 -> 浅色，回退到 white（非旧 warm）。
    expect(
      resolvePaperThemeOnAppDarkChange({
        currentPaperTheme: restoredInDark,
        fallbackPaperTheme: 'white',
        hasManualPaperOverride: false,
        autoAppliedNight: true,
        prevIsDark: true,
        nextIsDark: false,
      }),
    ).toBe('white');

    // 5. 退出后在浅色 / 深色下重新打开阅读器，按 follow_app 分别落到 white / night。
    expect(
      resolveEffectiveReaderPaperTheme({
        savedPaperTheme: 'white',
        hasManualPaperOverride: false,
        isAppDark: false,
      }),
    ).toBe('white');
    expect(
      resolveEffectiveReaderPaperTheme({
        savedPaperTheme: 'white',
        hasManualPaperOverride: false,
        isAppDark: true,
      }),
    ).toBe('night');
  });
});
