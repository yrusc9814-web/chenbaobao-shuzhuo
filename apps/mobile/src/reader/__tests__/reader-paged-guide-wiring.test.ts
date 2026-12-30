/**
 * T-VAN-387-B2 P1-7：翻页阅读器首次指引 / 字体真预览 / 热同步句柄接线守卫。
 */
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

const overlayPath = '../BookReaderOverlay.tsx';
const overlay = readSource(overlayPath);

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

describe('翻页阅读器首次操作指引', () => {
  it('M04 四态状态机、pending 遮挡不展示不计时不写标记、按需读写已看标记与 3.5 秒时长', () => {
    expect(overlay).toContain('useState<PagedGuideState>(\'unknown\')');
    expect(overlay).toContain('resolvePagedGuideAfterSeenCheck({');
    expect(overlay).toContain('resolvePagedGuideVisibility({');
    expect(overlay).toContain('canShowPagedGuide({');
    expect(overlay).toContain('resolvePagedGuideDismiss(');
    expect(overlay).toContain('getReaderPagedGuideSeen');
    expect(overlay).toContain('markReaderPagedGuideSeen');
    expect(overlay).toContain('const PAGED_GUIDE_DURATION_MS = 3500;');
    expect(overlay).toContain('if (isPreview || !isPagedTurnMode(effectiveTurnMode)) {');
    expect(overlay).toContain('pagedGuideState !== \'pending\' || !canShowPagedGuideNow');
    expect(overlay).toContain('paused || !appActive');
  });

  it('绝对定位、不拦截触摸的兄弟浮层，位于正文三元之后', () => {
    const guideIndex = overlay.indexOf('左滑或点右侧翻页 · 轻点中间呼出菜单');
    expect(guideIndex).toBeGreaterThan(-1);
    expect(overlay.slice(Math.max(0, guideIndex - 500), guideIndex)).toContain('pointerEvents="none"');
    expect(guideIndex).toBeGreaterThan(overlay.indexOf('ListEmptyComponent'));
    expect(overlay).toContain("pagedGuideWrap: {\n    position: 'absolute',");
  });

  it('M04-R2 真实翻页经 onUserTurn 消费、顶栏 / 面板立即消退；测量重排 / 页信息变化绝不误消', () => {
    expect(overlay).toContain('const handlePagedToggleChrome = useCallback((): void => {\n      setTopBarVisible((previous) => !previous);\n      dismissPagedGuide();');
    expect(overlay).toContain('if (panel !== \'none\') {\n        dismissPagedGuide();\n      }');
    // 显式用户翻页事件与排版就绪状态都接进 PagedReaderView。
    expect(overlay).toContain('onUserTurn={dismissPagedGuide}');
    expect(overlay).toContain('onPagedReadyChange={setPagedViewportReady}');
    expect(overlay).toContain('pagedReady: pagedViewportReady,');
    expect(overlay).toContain('pagedReady: pagedViewportReadyRef.current,');
    // 页信息变化只同步进度，不再消费指引（测量重排 / 部分→完整测量绝不误消）。
    const pageChangedBlock = overlay.slice(
      overlay.indexOf('const handlePagedPageChanged = useCallback('),
      overlay.indexOf('const handlePagedChapterSlotChange = useCallback('),
    );
    expect(pageChangedBlock).not.toContain('dismissPagedGuide');
    expect(pageChangedBlock).not.toContain('classifyPagedPageChange');
    expect(overlay).not.toContain('pagedNavigationSyncRef');
    // 红线：<PagedReaderView> 严禁传 topBarVisible。
    expect(overlay).not.toContain('topBarVisible={');
    const guideEffect = overlay.slice(overlay.indexOf('const dismissPagedGuide = useCallback('));
    expect(guideEffect).toContain('markReaderPagedGuideSeen(driver)');
  });

  it('M04-R3 排版未就绪时指引不展示且暂停 3.5 秒倒计时，就绪恢复后继续走剩余时长', () => {
    const timerEffectStart = overlay.indexOf('// 3.5 秒自动消退');
    expect(timerEffectStart).toBeGreaterThan(-1);
    const timerEffectEnd = overlay.indexOf('// Aa 面板打开后串行预载', timerEffectStart);
    expect(timerEffectEnd).toBeGreaterThan(timerEffectStart);
    const timerEffect = overlay.slice(timerEffectStart, timerEffectEnd);
    expect(timerEffect).toContain(
      "if (pagedGuideState !== 'visible' || paused || !appActive || !pagedViewportReady) {",
    );
    expect(timerEffect).toContain(
      'pagedGuideRemainingRef.current = Math.max(0, remainingAtStart - elapsed);',
    );
    expect(timerEffect).toContain(
      '[appActive, dismissPagedGuide, pagedGuideState, paused, pagedViewportReady]',
    );

    const guideStart = overlay.indexOf("pagedGuideState === 'visible' &&");
    expect(guideStart).toBeGreaterThan(-1);
    const guideRender = overlay.slice(
      guideStart,
      overlay.indexOf('左滑或点右侧翻页 · 轻点中间呼出菜单', guideStart),
    );
    expect(guideRender).toContain("pagedGuideState === 'visible' &&");
    expect(guideRender).toContain('pagedViewportReady &&');
    expect(guideRender).toContain('isPagedTurnMode(effectiveTurnMode) &&');
    expect(guideRender).toContain('!isPreview ? (');
  });

  it('M04-R2：PagedReaderView 仅 performTurn 的 same_chapter / 跨章成功分支触发 onUserTurn；测量 / 页高退行 / 程序切章不触发；按可见快照上报 ready', () => {
    const pagedView = readSource('../PagedReaderView.tsx');
    expect(pagedView).toContain('readonly onUserTurn?: () => void;');
    expect(pagedView).toContain('readonly onPagedReadyChange?: (ready: boolean) => void;');
    expect(pagedView).toContain('onPagedReadyChange?.(!hasNoVisibleSnapshot);');
    expect(pagedView).toContain('}, [hasNoVisibleSnapshot, onPagedReadyChange]);');
    const performTurnBlock = pagedView.slice(
      pagedView.indexOf('const performTurn = useCallback('),
      pagedView.indexOf('const handleMeasured = useCallback('),
    );
    expect(performTurnBlock.match(/live\.onUserTurn\?\.\(\);/g) ?? []).toHaveLength(2);
    expect(performTurnBlock).not.toContain('if (target.kind === \'boundary\') {\n        live.onUserTurn');

    const measuredBlock = pagedView.slice(
      pagedView.indexOf('const handleMeasured = useCallback('),
      pagedView.indexOf('const handleBodyLayout = useCallback('),
    );
    expect(measuredBlock).not.toContain('onUserTurn');
    const bodyLayoutBlock = pagedView.slice(
      pagedView.indexOf('const handleBodyLayout = useCallback('),
      pagedView.indexOf('const handleLongPressAt = useCallback('),
    );
    expect(bodyLayoutBlock).not.toContain('onUserTurn');
    const navBlock = pagedView.slice(
      pagedView.indexOf('const navigationToken ='),
      pagedView.indexOf('if (propSlot === lastPropSlotRef.current)'),
    );
    expect(navBlock).not.toContain('onUserTurn');
  });
});

describe('Aa 字体真预览', () => {
  it('loadedBuiltinFonts 初值查原生加载态，打开 Aa 后经 InteractionManager 串行预载楷 / 仿宋', () => {
    expect(overlay).toContain("isBundledReaderFontLoaded('kai')");
    expect(overlay).toContain("isBundledReaderFontLoaded('fangsong')");
    expect(overlay).toContain('InteractionManager.runAfterInteractions');
    expect(overlay).toContain("for (const id of ['kai', 'fangsong'] as const)");
    expect(overlay).toContain('await preloadBundledReaderFont(id);');
    expect(overlay).toContain('task.cancel();');
    expect(overlay).toContain('loadedBuiltinFonts={loadedBuiltinFonts}');
  });

  it('ReaderFontPill 支持 previewFontStyle，song 立即可预览、kai / fangsong 就绪后预览', () => {
    expect(overlay).toContain('readonly previewFontStyle?: TextStyle;');
    expect(overlay).toContain('previewFontStyle,');
    expect(overlay).toContain("option.id === 'song'");
    expect(overlay).toContain('option.id === \'kai\' && loadedBuiltinFonts.kai');
    expect(overlay).toContain('option.id === \'fangsong\' && loadedBuiltinFonts.fangsong');
    expect(overlay).toContain("readerBodyFontStyle('song')");
    const pill = functionDeclaration('ReaderFontPill');
    expect(allNodes(pill).filter((node) => tagName(node) === 'Pressable')).toHaveLength(1);
    const controls = functionDeclaration('ReaderFontControls');
    expect(allNodes(controls).filter((node) => tagName(node) === 'Pressable')).toHaveLength(1);
  });
});

describe('阅读器热同步句柄与红线', () => {
  it('句柄暴露 syncBodyFont 返回 Promise<ReaderFontApplyResult>，经 controller.applyExternalFamily 热同步', () => {
    expect(overlay).toContain('type ReaderFontApplyResult,');
    expect(overlay).toContain(
      'syncBodyFont: (family: ReaderFontFamily) => Promise<ReaderFontApplyResult>;',
    );
    expect(overlay).toContain('const controller = bodyFontController.current;');
    expect(overlay).toContain("return Promise.resolve('applied');");
    expect(overlay).toContain('return controller.applyExternalFamily(family);');
    expect(overlay).toContain('() => ({ requestExit, closePanel, syncBodyFont })');
  });

  it('正文组件与 isPagedTurnMode(turnModeRef.current) 次数保持红线', () => {
    expect(overlay.match(/<ReaderBodyText\b/g) ?? []).toHaveLength(1);
    expect(overlay.match(/if \(isPagedTurnMode\(turnModeRef\.current\)\)/g) ?? []).toHaveLength(4);
  });
});
