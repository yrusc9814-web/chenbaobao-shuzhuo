/**
 * VAN-430 / VAN-431 / VAN-432：阅读器听书接线、隔离与门禁守护（源码 + AST 断言）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../../../..');
const READER_DIR = path.join(REPO_ROOT, 'apps', 'mobile', 'src', 'reader');

function readRepo(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

const overlayPath = 'BookReaderOverlay.tsx';
const overlay = readFileSync(path.join(READER_DIR, overlayPath), 'utf8');
const overlaySf = ts.createSourceFile(
  overlayPath,
  overlay,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const pagedView = readFileSync(path.join(READER_DIR, 'PagedReaderView.tsx'), 'utf8');
const components = readFileSync(path.join(READER_DIR, 'ReaderTtsComponents.tsx'), 'utf8');
const workflow = readRepo('.github/workflows/build-android-apk.yml');
const design = readRepo('DESIGN.md');
const ttsModuleIndex = readRepo('apps/mobile/modules/glint-tts/src/index.ts');

function allNodes(root: ts.Node): ts.Node[] {
  const result: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    result.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return result;
}

function arrowFunction(name: string): ts.Node {
  const found = allNodes(overlaySf).find(
    (node) =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(overlaySf) === name &&
      node.initializer !== undefined,
  );
  if (found === undefined || !ts.isVariableDeclaration(found) || found.initializer === undefined) {
    throw new Error(`缺少 ${name}`);
  }
  return found.initializer;
}

function tagName(node: ts.Node, sf: ts.SourceFile): string | undefined {
  if (ts.isJsxElement(node)) return node.openingElement.tagName.getText(sf);
  if (ts.isJsxSelfClosingElement(node)) return node.tagName.getText(sf);
  if (ts.isJsxOpeningElement(node)) return node.tagName.getText(sf);
  return undefined;
}

describe('阅读器听书入口（VAN-431）', () => {
  it('顶栏在 Aa 之后渲染独立的 ReaderAudioKey，且位于非查阅分支内', () => {
    const aaIndex = overlay.indexOf('label="Aa"');
    const audioIndex = overlay.indexOf('<ReaderAudioKey');
    const fragmentGuardIndex = overlay.lastIndexOf('{isPreview ? null : (', aaIndex);
    expect(aaIndex).toBeGreaterThan(-1);
    expect(audioIndex).toBeGreaterThan(aaIndex);
    expect(fragmentGuardIndex).toBeGreaterThan(-1);
    const fragmentCloseIndex = overlay.indexOf('</>', aaIndex);
    expect(fragmentCloseIndex).toBeGreaterThan(audioIndex);
    // 既有顶栏守护不破：ReaderIconKey 只出现一次（退出返回键）。
    expect(overlay.match(/<ReaderIconKey\b/g) ?? []).toHaveLength(1);
  });

  it('离线语音引擎不可用时温和提示，不崩溃、不启动假播放', () => {
    const handler = arrowFunction('handleAudioKeyPress').getText(overlaySf);
    expect(handler).toContain('isGlintTtsAvailable()');
    expect(handler).toContain('当前版本暂未内置离线语音引擎');
    expect(handler).toContain("togglePanel('tts')");
    expect(handler).toContain('startTtsForCurrentChapter()');
  });

  it('底部播控条与面板挂载：显式退出键绑定 handleExitTts', () => {
    expect(overlay).toContain('const reserveTtsBarSpace = !isPreview && ttsMiniBarVisible;');
    expect(overlay).toContain("const renderTtsBar = reserveTtsBarSpace && panel === 'none';");
    expect(overlay).toContain('{renderTtsBar ? (');
    expect(overlay).not.toContain('{!isPreview && ttsMiniBarVisible ? (');
    expect(overlay).toContain('<ReaderTtsMiniBar');
    expect(overlay).toContain('onExit={handleExitTts}');
    expect(overlay).toContain(") : panel === 'tts' && !isPreview ? (");
    expect(overlay).toContain('onExitTts={handleExitTts}');
    expect(overlay).toContain('<ReaderTtsFollowPill');
  });
});

describe('evidence_preview 严格隔离（VAN-431）', () => {
  it('查阅模式不渲染听书入口 / 播控条 / 面板 / 浮标', () => {
    const aaIndex = overlay.indexOf('label="Aa"');
    expect(overlay.lastIndexOf('{isPreview ? null : (', aaIndex)).toBeGreaterThan(-1);
    expect(overlay).toContain('const reserveTtsBarSpace = !isPreview && ttsMiniBarVisible;');
    expect(overlay).toContain('{renderTtsBar ? (');
    expect(overlay).toContain(") : panel === 'tts' && !isPreview ? (");
    expect(overlay).toContain('<ReaderTtsFollowPill');
  });

  it('挂载读取、事件订阅与播放控制入口全部有 isPreview 守卫', () => {
    expect(overlay).toContain('if (isPreview || ttsMountLoadedRef.current)');
    const subscribeStart = overlay.indexOf('// 原生事件订阅');
    const subscribeEnd = overlay.indexOf('addTtsStateChangedListener', subscribeStart);
    expect(subscribeStart).toBeGreaterThan(-1);
    expect(subscribeEnd).toBeGreaterThan(subscribeStart);
    expect(overlay.slice(subscribeStart, subscribeEnd)).toMatch(/if \(isPreview\) \{\s*return undefined;\s*\}/);
    const handler = arrowFunction('handleAudioKeyPress').getText(overlaySf);
    expect(handler).toMatch(/^useCallback\(\(\): void => \{\s*if \(isPreview\) \{\s*return;\s*\}/);
  });
});

describe('退出语义：requestExit 保持后台播音，显式退出才 stopPlayback', () => {
  it('requestExit 不调用 stopPlayback，仍排空进度队列', () => {
    const requestExit = arrowFunction('requestExit').getText(overlaySf);
    expect(requestExit).not.toContain('stopPlayback');
    expect(requestExit).toMatch(/await flushSeconds\(\);\s*await queueProgressSave\(\);/);
  });

  it('handleExitTts 先 stopPlayback 确认成功再排空时长并收起播控条', () => {
    const exit = arrowFunction('handleExitTts').getText(overlaySf);
    const stopIndex = exit.indexOf('const stopped = await stopPlayback();');
    expect(stopIndex).toBeGreaterThan(-1);
    expect(exit).toContain('退出听书没有成功，请稍后再试');
    const flushIndex = exit.indexOf('await flushTtsListeningSeconds(true);');
    expect(flushIndex).toBeGreaterThan(stopIndex);
    const clearIntentIndex = exit.indexOf('clearTtsFollowIntent(session.bookId);');
    expect(clearIntentIndex).toBeGreaterThan(flushIndex);
    const clearUiIndex = exit.indexOf('setTtsMiniBarVisible(false);');
    expect(clearUiIndex).toBeGreaterThan(flushIndex);
    expect(exit).toContain('setTtsHighlight(null);');
    expect(exit).toContain('setTtsManualDetached(false);');
    expect(exit).toContain('setTtsSessionChapterIndex(null);');
    expect(exit).toContain('setTtsSleepTimerState(\'off\');');
  });
});

describe('听书时长与进度同步（VAN-431 / 18C 返修）', () => {
  it('时长复用共享 flushTtsListeningSecondsByBook 按真实 bookId 入账并支持失败退回', () => {
    const flush = arrowFunction('flushTtsListeningSeconds').getText(overlaySf);
    expect(flush).toContain('flushTtsListeningSecondsByBook({');
    expect(flush).toContain('drainListeningSecondsByBook: drainTtsListeningSecondsByBook');
    expect(flush).toContain('restoreListeningSeconds: restoreTtsListeningSeconds');
    expect(flush).toContain('recordActiveReadingTime,');
    expect(flush).not.toContain('drainTtsListeningSeconds()');
    expect(flush).toContain('今日有效阅读满三分钟');
    expect(flush).toContain('onReward');
  });

  it('应用根 index.tsx 挂载 useBackgroundTts，后台续播与按书排空始终生效', () => {
    const appIndex = readRepo('apps/mobile/app/index.tsx');
    expect(appIndex).toContain("import { useBackgroundTts } from '../src/tts/use-background-tts';");
    expect(appIndex).toContain('useBackgroundTts({');
    expect(appIndex).toContain("reader.session !== null && readerMode !== 'evidence_preview'");
    expect(appIndex).toContain('activeReadingBookId:');
    expect(appIndex).toContain('onStatsChanged:');

    const hook = readRepo('apps/mobile/src/tts/use-background-tts.ts');
    expect(hook).toContain('addTtsChapterCompletedListener');
    expect(hook).toContain('addTtsStateChangedListener');
    expect(hook).toContain('flushTtsListeningSecondsByBook(');
    expect(hook).toContain('continueTtsToNextChapterInBackground(event, continueDeps)');
    expect(hook).toContain('activeBookIdRef.current !== event.bookId');
    expect(hook).toContain('AppState.addEventListener');
    expect(hook).toContain('setInterval(() => {');
    expect(hook).toContain('}, 15000);');

    const coordinator = readRepo('apps/mobile/src/tts/background-tts-coordinator.ts');
    expect(coordinator).toContain('export function flushTtsListeningSecondsByBook');
    expect(coordinator).toContain('export async function continueTtsToNextChapterInBackground');
    expect(coordinator).toContain('chunkListeningSeconds(rawSeconds, 60)');
    expect(coordinator).toContain('restoreListeningSeconds(bookId, remaining)');
    expect(coordinator).toContain('newlyRewarded');
    expect(coordinator).toContain('result.newlyRewarded');
    expect(coordinator).toContain('resolveReaderProgressAnchors(');
    expect(coordinator).toContain("mode: 'reading'");
    expect(coordinator).toContain('isChapterContinuation: true');
    expect(coordinator).toContain('stoppedBySleepTimer === true');
    expect(coordinator).toContain('loadReaderSession(');
  });

  it('前台朗读时暂停前台 1 秒 tick，避免重复记秒', () => {
    expect(overlay).toContain(
      "const ttsForegroundPlaying = !isPreview && ttsMiniBarVisible && ttsState === 'playing';",
    );
    expect(overlay).toMatch(
      /if \(mode !== 'reading' \|\| !appActive \|\| paused \|\| ttsForegroundPlaying\) \{/,
    );
  });

  it('原生事件订阅覆盖 6 类事件，并在进度事件里节流写库', () => {
    for (const listener of [
      'addTtsStateChangedListener',
      'addTtsProgressListener',
      'addTtsChapterCompletedListener',
      'addTtsVoiceDownloadProgressListener',
      'addTtsSleepTimerFinishedListener',
      'addTtsErrorListener',
    ]) {
      expect(overlay).toContain(`${listener}(`);
    }
    const progressStart = overlay.indexOf('addTtsProgressListener(');
    const progressBlock = overlay.slice(progressStart, progressStart + 6500);
    expect(progressBlock).toContain('ttsLastSaveKeyRef.current !== saveKey');
    expect(progressBlock).toContain('isTargetInPagedRange(pagedPageInfoRef.current, target)');
    expect(progressBlock).toContain('setPagedNavigation({');
    expect(progressBlock).toContain('resolveTtsScrollTargetSlot(');
    expect(progressBlock).toContain('isTtsScrollFollowPaused(scrollFollowRef.current, Date.now())');
  });

  it('18C 返修：分页翻页用词级 wordUtf16Start、手动切章防拉回、过期会话事件丢弃、滚动暂停不覆写', () => {
    const progressStart = overlay.indexOf('addTtsProgressListener(');
    const progressEnd = overlay.indexOf('addTtsChapterCompletedListener(', progressStart);
    const progressBlock = overlay.slice(progressStart, progressEnd);

    // 词级发声位置参与分页自动翻页，但高亮仍使用整句区间。
    expect(progressBlock).toContain('event.wordUtf16Start');
    expect(progressBlock).toContain('const navOffset =');
    expect(progressBlock).toContain('utf16Start: navOffset');
    expect(progressBlock).toContain('const pagedNavKey = `${slot}:${event.paragraphIndex}:${navOffset}`;');
    expect(progressBlock).toContain('utf16Start: event.sentenceUtf16Start,');
    expect(progressBlock).toContain('utf16End: event.sentenceUtf16End,');

    // 过期会话事件丢弃。
    expect(progressBlock).toContain('ttsActiveSessionIdRef.current !== null');
    expect(progressBlock).toContain('event.playbackSessionId < ttsActiveSessionIdRef.current');

    // 滚动 6 秒防劫持暂停窗口：仅更新高亮，不覆写 paragraphIndexRef、不 queueProgressSave。
    const pausedIndex = progressBlock.indexOf('isTtsScrollFollowPaused(scrollFollowRef.current, Date.now())');
    const highlightIndex = progressBlock.indexOf('setTtsHighlight(highlight);');
    const paragraphWriteIndex = progressBlock.indexOf('paragraphIndexRef.current = event.paragraphIndex;');
    const saveCallIndex = progressBlock.indexOf('void queueProgressSave();');
    expect(pausedIndex).toBeGreaterThan(-1);
    expect(highlightIndex).toBeGreaterThan(-1);
    expect(highlightIndex).toBeLessThan(pausedIndex);
    expect(paragraphWriteIndex).toBeGreaterThan(pausedIndex);
    expect(saveCallIndex).toBeGreaterThan(pausedIndex);
    expect(progressBlock.slice(pausedIndex, paragraphWriteIndex)).toContain('return;');

    // 手动切章硬守卫：无条件丢弃脱离态进度事件，session 章号始终同步。
    expect(progressBlock).toContain('setTtsSessionChapterIndex((previous) =>');
    expect(progressBlock).toContain('if (ttsManualChapterDetachedRef.current) {');
    expect(progressBlock).not.toContain('event.chapterIndex !== chapters[currentSlot]?.chapterIndex');

    // 手动切章入口经统一辅助同步脱离态与跟随意图（不改 goToChapter 依赖数组）。
    const goTo = arrowFunction('goToChapter').getText(overlaySf);
    expect(goTo).toContain('syncTtsChapterDetachRef.current(targetChapterIndex);');
    expect(goTo).toContain('[chapters, clearScrollRestore, effectiveTurnMode, onPanelChange, queueProgressSave]');
    const reset = arrowFunction('handleResetProgress').getText(overlaySf);
    expect(reset).toContain('syncTtsChapterDetachRef.current(chapters[0]?.chapterIndex ?? 0);');
    const pagedChange = arrowFunction('handlePagedChapterSlotChange').getText(overlaySf);
    expect(pagedChange).toContain('syncTtsChapterDetachRef.current(targetChapterIndex);');

    // 章尾续播先原子续播（携带来源会话号 / 来源章号）再切页写进度。
    const chapterStart = overlay.indexOf('addTtsChapterCompletedListener((event) => {');
    const chapterEnd = overlay.indexOf('addTtsVoiceDownloadProgressListener(', chapterStart);
    const chapterBlock = overlay.slice(chapterStart, chapterEnd);
    expect(chapterBlock).toContain('isChapterContinuation: true,');
    expect(chapterBlock).toContain('expectedPlaybackSessionId: event.playbackSessionId,');
    expect(chapterBlock).toContain('expectedSourceChapterIndex: event.chapterIndex,');
    expect(overlay).toContain('const isContinuation = options?.isChapterContinuation === true;');
  });

  it('18C 返修：选音色等原生成功再落库；删音色失败提示 error 并无条件回退 suqing', () => {
    const select = arrowFunction('handleSelectVoice').getText(overlaySf);
    const awaitIndex = select.indexOf('const ok = await setNativeTtsVoice(voiceId);');
    expect(awaitIndex).toBeGreaterThan(-1);
    const afterAwait = select.slice(awaitIndex);
    expect(afterAwait).toContain('if (ok !== true)');
    expect(afterAwait).toContain('切换音色没有成功，请稍后再试');
    const okIndex = afterAwait.indexOf('if (ok !== true)');
    const setRefIndex = afterAwait.indexOf('ttsVoiceIdRef.current = voiceId;');
    const setStateIndex = afterAwait.indexOf('setTtsVoiceId(voiceId);');
    const setPrefsIndex = afterAwait.indexOf('setTtsPreferences(driver, { voiceId })');
    expect(setRefIndex).toBeGreaterThan(okIndex);
    expect(setStateIndex).toBeGreaterThan(setRefIndex);
    expect(setPrefsIndex).toBeGreaterThan(setStateIndex);

    const del = arrowFunction('handleDeleteVoice').getText(overlaySf);
    expect(del).toContain('const activeBeforeDelete = ttsVoiceIdRef.current;');
    expect(del.indexOf('const activeBeforeDelete = ttsVoiceIdRef.current;')).toBeLessThan(
      del.indexOf('deleteVoice(voiceId)'),
    );
    expect(del).toContain('result.error');
    expect(del).toContain("result.fallbackVoiceId === 'suqing'");
    expect(del).toContain('resolveVoiceDeletionFallback(activeBeforeDelete, voiceId)');
    expect(del).toContain("setTtsPreferences(driver, { voiceId: 'suqing' })");
  });

  it('既有进度漏斗守护不破：saveReaderProgress 仅 1 处、slot <= 0 仅 4 处、无 slot < 0', () => {
    expect(overlay.match(/\bsaveReaderProgress\(/g)?.length ?? 0).toBe(1);
    expect(overlay.match(/if \(slot <= 0\)/g)?.length ?? 0).toBe(4);
    expect(overlay).not.toContain('slot < 0');
    expect(overlay.match(/if \(isPagedTurnMode\(turnModeRef\.current\)\)/g)?.length ?? 0).toBe(4);
  });
});

describe('ReaderTtsComponents.tsx 工艺红线（VAN-431）', () => {
  const sf = ts.createSourceFile(
    'ReaderTtsComponents.tsx',
    components,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  it('无嵌套 Pressable', () => {
    const pressables = allNodes(sf).filter(
      (node) =>
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        tagName(node, sf) === 'Pressable',
    );
    expect(pressables.length).toBeGreaterThan(0);
    for (const node of pressables) {
      for (let current = node.parent; current; current = current.parent) {
        if (
          (ts.isJsxElement(current) &&
            tagName(current, sf) === 'Pressable' &&
            current.openingElement !== node) ||
          (ts.isJsxSelfClosingElement(current) && tagName(current, sf) === 'Pressable')
        ) {
          throw new Error('ReaderTtsComponents 存在嵌套 Pressable');
        }
      }
    }
  });

  it('无三方视觉库、无阴影/模糊/渐变、无 emoji、无 SerifText fontWeight', () => {
    expect(components).not.toContain('expo-blur');
    expect(components).not.toContain('expo-linear-gradient');
    expect(components).not.toContain('LinearGradient');
    expect(components).not.toContain('shadowColor');
    expect(components).not.toContain('elevation');
    expect(components).not.toContain('blurRadius');
    expect(components).not.toMatch(/<SerifText[\s\S]{0,300}?fontWeight/);
    expect(components).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(components).not.toMatch(/<SerifText\b/);
  });

  it('热区 >= 48×48dp、描边宽度恒定、三档纸色字段', () => {
    expect(components).toContain('const TTS_TOUCH = 48;');
    expect(components).toContain('export const TTS_MINI_BAR_HEIGHT = 64;');
    expect(components).toMatch(/audioKeyHit: \{\s*width: TTS_TOUCH,\s*height: TTS_TOUCH,/);
    expect(components).toMatch(/miniBarKey: \{\s*width: TTS_TOUCH,\s*height: TTS_TOUCH,/);
    expect(components).toMatch(/voiceActionKey: \{\s*width: TTS_TOUCH,\s*height: TTS_TOUCH,/);
    expect(components).toMatch(/optionPill: \{\s*minWidth: TTS_TOUCH,\s*minHeight: TTS_TOUCH,/);
    expect(components).toMatch(/followPill: \{\s*minHeight: TTS_TOUCH,/);
    expect(components).toContain('borderWidth: 1,');
    expect(components).not.toMatch(/borderWidth:\s*0\b/);
    expect(components).toContain('theme.paper');
    expect(components).toContain('theme.ink');
    expect(components).toContain('theme.ink2');
    expect(components).toContain('theme.hairline');
    expect(components).toContain('Headphones');
    expect(components).toContain('ReaderTtsPanel');
  });

  it('语速四档与定时六档（含播完本章）齐全', () => {
    for (const speed of ["label: '0.8x'", "label: '1.0x'", "label: '1.2x'", "label: '1.5x'"]) {
      expect(components).toContain(speed);
    }
    for (const label of ["label: '关闭'", "label: '15 分'", "label: '30 分'", "label: '45 分'", "label: '60 分'", "label: '播完本章'"]) {
      expect(components).toContain(label);
    }
    expect(components).toContain("value: 'end_of_chapter'");
    expect(components).toContain('停止后台播音并关闭通知栏控制');
  });
});

describe('PagedReaderView 非侵入式高亮与底部预留（VAN-430）', () => {
  it('声明 ttsHighlight / bottomReserveHeight 与页末字段', () => {
    expect(pagedView).toContain('readonly ttsHighlight?: TtsActiveHighlight | null;');
    expect(pagedView).toContain('readonly bottomReserveHeight?: number;');
    expect(pagedView).toContain('readonly endParagraphIndex?: number;');
    expect(pagedView).toContain('readonly endLocalCharOffset?: number;');
    expect(pagedView).toContain('computePagedTtsHighlightRects({');
    expect(pagedView).toContain('backgroundColor: ttsHighlightColor,');
  });

  it('视口高度扣除底部预留且保留既有 resolvePagedViewportHeight 调用', () => {
    expect(pagedView).toContain(
      'const baseViewportHeight = resolvePagedViewportHeight(window.height, insets.top, insets.bottom);',
    );
    expect(pagedView).toContain('const viewportHeight = Math.max(1, baseViewportHeight - safeBottomReserve);');
    expect(pagedView).toContain('{safeBottomReserve > 0 ? <View style={{ height: safeBottomReserve }} /> : null}');
  });

  it('高亮覆盖层为 GestureDetector 之后的兄弟节点，且无 borderWidth', () => {
    const nextCurlIndex = pagedView.indexOf('{visibleCurl !== null ? (');
    const layerIndex = pagedView.indexOf('styles.ttsHighlightLayer');
    const detectorClose = pagedView.indexOf('</GestureDetector>');
    expect(detectorClose).toBeGreaterThan(-1);
    expect(layerIndex).toBeGreaterThan(detectorClose);
    expect(nextCurlIndex).toBeGreaterThan(layerIndex);
    expect(pagedView).not.toMatch(/borderWidth/);
    expect(pagedView).not.toMatch(/chromeVisible|chromeHeight|topBarHeight/);
  });
});

describe('批次 18B 返修守护（P0-1 / P0-2 / P1-3 / P1-4）', () => {
  it('P0-1：startPlayback 前先切乐观态，resolve 后绝不把 playing 覆盖回 loading', () => {
    const startFn = arrowFunction('startTtsForCurrentChapter').getText(overlaySf);
    const awaitIndex = startFn.indexOf('const ok = await startPlayback(payload);');
    expect(awaitIndex).toBeGreaterThan(-1);
    const beforeStart = startFn.slice(0, awaitIndex);
    expect(beforeStart).toContain('const prevBookId = ttsBookIdRef.current;');
    expect(beforeStart).toContain('const prevVisible = ttsMiniBarVisibleRef.current;');
    expect(beforeStart).toContain('const prevState = ttsStateRef.current;');
    expect(beforeStart).toContain('ttsBookIdRef.current = session.bookId;');
    expect(beforeStart).toContain('ttsMiniBarVisibleRef.current = true;');
    expect(beforeStart).toContain('setTtsMiniBarVisible(true);');
    expect(beforeStart).toContain("if (prevState !== 'playing') {");
    expect(beforeStart).toContain("ttsStateRef.current = 'loading';");
    const afterStart = startFn.slice(awaitIndex);
    expect(afterStart).toContain('if (ttsStateEventSeqRef.current === stateSeqAtStart) {');
    expect(afterStart).toContain('ttsStateRef.current = prevState;');
    expect(afterStart).toContain('ttsBookIdRef.current = prevBookId;');
    expect(afterStart).toContain('离线朗读没能启动，请稍后再试');
    // resolve 之后唯一的 setTtsState('loading') 只能位于 idle 兜底分支内。
    expect(afterStart.match(/setTtsState\('loading'\)/g) ?? []).toHaveLength(1);
    expect(afterStart).toMatch(
      /if \(ttsStateRef\.current === 'idle'\) \{\s*ttsStateRef\.current = 'loading';\s*setTtsState\('loading'\);/,
    );
  });

  it('P0-2：stopped/idle 先记录 wasThisBook 再清 ref，并强制 flush 收听秒数', () => {
    const flush = arrowFunction('flushTtsListeningSeconds').getText(overlaySf);
    expect(flush).toContain('_forceForCurrentBook = false');
    // 18C：复用共享按书入账（不再按本本书过滤，避免后台其他书秒数被丢弃）。
    expect(flush).toContain('flushTtsListeningSecondsByBook({');
    expect(flush).toContain('drainListeningSecondsByBook: drainTtsListeningSecondsByBook');

    const listenerStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const listenerEnd = overlay.indexOf('addTtsProgressListener(', listenerStart);
    expect(listenerStart).toBeGreaterThan(-1);
    expect(listenerEnd).toBeGreaterThan(listenerStart);
    const listener = overlay.slice(listenerStart, listenerEnd);
    expect(listener).toMatch(
      /const wasThisBook =\s*ttsBookIdRef\.current === session\.bookId \|\| event\.bookId === session\.bookId;/,
    );
    const wasIndex = listener.indexOf('const wasThisBook');
    const clearIndex = listener.indexOf('ttsBookIdRef.current = null;', wasIndex);
    const flushIndex = listener.indexOf('void flushTtsListeningSeconds(true);', wasIndex);
    expect(clearIndex).toBeGreaterThan(wasIndex);
    expect(flushIndex).toBeGreaterThan(clearIndex);

    expect(overlay).toContain('flushTtsListeningSecondsRef.current = flushTtsListeningSeconds;');
    expect(overlay).toMatch(
      /if \(ttsBookIdRef\.current === session\.bookId\) \{\s*void flushTtsListeningSecondsRef\.current\(true\);\s*\}/,
    );
  });

  it('P1-3：事件类型补齐定时字段，剩余时间真实倒计时，定时结束复位 off', () => {
    expect(ttsModuleIndex).toContain('readonly sleepTimerMode?: TtsSleepTimerPreset | null;');
    expect(ttsModuleIndex).toContain('readonly sleepTimerRemainingMs?: number | null;');

    const listenerStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const listenerEnd = overlay.indexOf('addTtsProgressListener(', listenerStart);
    const listener = overlay.slice(listenerStart, listenerEnd);
    expect(listener).toContain('normalizeTtsSleepTimer(event.sleepTimerMode)');
    expect(listener).toContain('typeof event.sleepTimerRemainingMs === \'number\'');
    expect(listener).toContain(
      'ttsSleepDeadlineMsRef.current = remainingMs !== null ? Date.now() + remainingMs : 0;',
    );

    const selectStart = overlay.indexOf('const handleSelectSleepTimer = useCallback(');
    const selectEnd = overlay.indexOf('const handleSelectVoice = useCallback(', selectStart);
    const selectFn = overlay.slice(selectStart, selectEnd);
    expect(selectFn).toContain('const remainingMs = minutes * 60 * 1000;');
    expect(selectFn).toContain('ttsSleepDeadlineMsRef.current = Date.now() + remainingMs;');
    expect(selectFn).toMatch(/ttsSleepDeadlineMsRef\.current = 0;/);

    const countdownStart = overlay.indexOf('const ttsSleepCountdownActive');
    expect(countdownStart).toBeGreaterThan(-1);
    const countdown = overlay.slice(countdownStart, countdownStart + 900);
    expect(countdown).toContain('!isPreview && ttsSleepRemainingMs !== null && ttsSleepRemainingMs > 0');
    expect(countdown).toContain('ttsSleepDeadlineMsRef.current - Date.now()');
    expect(countdown).toContain('setTtsSleepRemainingMs(remainingMs > 0 ? remainingMs : null);');
    expect(countdown).toMatch(/\}, 10000\);/);

    const finishedStart = overlay.indexOf('addTtsSleepTimerFinishedListener((event) => {');
    const finished = overlay.slice(finishedStart, finishedStart + 1800);
    expect(finished).toContain('ttsSleepDeadlineMsRef.current = 0;');
    expect(finished).toContain("ttsSleepTimerRef.current = 'off';");
    expect(finished).toContain("setTtsSleepTimerState('off');");
    expect(finished).toContain('setTtsSleepRemainingMs(null);');
  });

  it('P1-4：滚动底部留白含 insets.bottom，快照恢复同步会话态与滚动位置', () => {
    expect(overlay).toContain('{ paddingBottom: 32 + TTS_MINI_BAR_HEIGHT + insets.bottom }');

    const snapshotStart = overlay.indexOf('void getTtsPlaybackSnapshot().then((snapshot) => {');
    const snapshotEnd = overlay.indexOf('// 原生事件订阅', snapshotStart);
    expect(snapshotStart).toBeGreaterThan(-1);
    expect(snapshotEnd).toBeGreaterThan(snapshotStart);
    const snapshot = overlay.slice(snapshotStart, snapshotEnd);
    expect(snapshot).toContain('normalizeTtsVoiceId(snapshot.voiceId)');
    expect(snapshot).toContain('normalizeTtsSpeed(snapshot.speed)');
    expect(snapshot).toContain('normalizeTtsSleepTimer(snapshot.sleepTimerMode)');
    expect(snapshot).toContain('ttsSleepDeadlineMsRef.current');
    expect(snapshot).toContain('restoreTargetRef.current = 0;');
    expect(snapshot).toContain('restoredRef.current = true;');
    expect(snapshot).toContain('resolveTtsScrollTargetSlot(');
    expect(snapshot).toMatch(/requestAnimationFrame\(\(\) => \{/);
  });

  it('P1-4：CI 缓存键哈希子 crate、llvm-readelf -lW、rustc 兼容 2.x 且要求 >= 1.87', () => {
    expect(workflow).toContain(
      "hashFiles('apps/mobile/modules/glint-tts/rust/Cargo.lock', 'apps/mobile/modules/glint-tts/rust/Cargo.toml', 'apps/mobile/modules/glint-tts/rust/crates/*/Cargo.toml')",
    );
    expect(workflow).toContain('"$LLVM_READELF" -lW "$SO_PATH"');
    expect(workflow).toContain('rustc ([2-9]\\.|1\\.(8[7-9]|9[0-9]|[1-9][0-9]{2}))');
    expect(workflow).toContain('rustc >= 1.87 required');
  });
});

describe('CI 门禁与 DESIGN.md（VAN-432 / 18C 返修）', () => {
  it('单 ABI Rust 构建 + 16KB 页对齐硬断言（在 Rust workspace 目录执行 cargo ndk）', () => {
    expect(workflow).toContain('Setup Rust and cargo-ndk');
    expect(workflow).toContain('Build glint-tts native library (single ABI) and verify 16KB ELF alignment');
    expect(workflow).toContain('actions/cache@v4');
    expect(workflow).toContain('ANDROID_NDK_HOME="$ANDROID_HOME/ndk/27.1.12297006"');
    expect(workflow).toContain('RUST_DIR="$GITHUB_WORKSPACE/apps/mobile/modules/glint-tts/rust"');
    expect(workflow).toContain('cd "$RUST_DIR"');
    expect(workflow).toContain('cargo ndk -t "$TARGET_ABI" --platform 26 -o "$JNI_LIBS" build --release');
    expect(workflow).not.toContain('--manifest-path apps/mobile/modules/glint-tts/rust/Cargo.toml');
    expect(workflow).toContain('llvm-readelf');
    expect(workflow).toContain('\\( -type f -o -type l \\)');
    expect(workflow).toContain('[ -x "$LLVM_READELF" ]');
    expect(workflow).toContain('16384');
    expect(workflow).toContain('0x4000');
    expect(workflow).toContain('aarch64-linux-android');
    expect(workflow).toContain('x86_64-linux-android');
  });

  it('双源回退下载内置 GGUF 在镜像循环内校验字节数与 SHA-256 并原子替换 .tmp', () => {
    expect(workflow).toContain('Fetch and verify bundled MiliTTS GGUF assets');
    expect(workflow).toContain('71f78eee0a7c6c8b4baec279e146149ae69ad8e4');
    expect(workflow).toContain('https://huggingface.co/kevinzhow/mili-tts/resolve/${COMMIT}');
    expect(workflow).toContain('https://hf-mirror.com/kevinzhow/mili-tts/resolve/${COMMIT}');
    expect(workflow).toContain('apps/mobile/modules/glint-tts/android/src/main/assets/tts');
    expect(workflow).toContain('"1969088"');
    expect(workflow).toContain('"fe32d8f5f578ffae197ff47a2e3851adc4b15ceafe1a2394245f40fe69d10a7d"');
    expect(workflow).toContain('"5054688"');
    expect(workflow).toContain('"37d2f9f1754fe12b677038dc17d2cbfef2ca4c29d0d1af244312efb31af5c8f0"');
    expect(workflow).toContain('curl -fsSL --retry 3 --connect-timeout 20 --max-time 180');
    // 同一镜像回退循环内校验：.tmp -> 尺寸/SHA -> mv
    expect(workflow).toContain('fetch_verified_asset()');
    expect(workflow).toContain('tmp="${dest}.tmp"');
    expect(workflow).toContain('mv -f "$tmp" "$dest"');
    expect(workflow).toContain('rm -f "$tmp"');
    expect(workflow).not.toContain('fetch_with_fallback');
  });

  it('85 MB 红线与 APK 打包完整性硬断言（zipalign 16KB / 全 APK 单 ABI / 解包重算 GGUF）', () => {
    expect(workflow).toContain('REDLINE_MB=85');
    expect(workflow).toContain('85MB_REDLINE');
    expect(workflow).not.toContain('REDLINE_MB=75');
    expect(workflow).toContain('## Bundled TTS assets (.gguf)');
    expect(workflow).toContain('lib/${TARGET_ABI}/libglint_tts.so');
    expect(workflow).toContain('assets/tts/mili-yomi-zh-q4_1.gguf');
    expect(workflow).toContain('assets/tts/mili-tts-zh-suqing-q8_0.gguf');
    expect(workflow).toContain('OTHER_TTS_SO');
    // 全 APK 单 ABI 目录断言。
    expect(workflow).toContain('LIB_ABIS=');
    expect(workflow).toContain("grep -E '^lib/[^/]+/'");
    expect(workflow).toContain('non-target ABI lib directories');
    // zipalign -c -P 16 校验未压缩 .so 16KB 文件偏移对齐。
    expect(workflow).toContain('-name zipalign');
    expect(workflow).toContain('"$ZIPALIGN" -c -P 16 -v 4 "$APK"');
    // 从 APK 内 unzip -p 现场重算 GGUF 字节数与 SHA-256。
    expect(workflow).toContain('verify_apk_gguf()');
    expect(workflow).toContain('unzip -p "$APK" "$entry"');
    expect(workflow).toContain('verify_apk_gguf "assets/tts/mili-yomi-zh-q4_1.gguf" "1969088"');
    expect(workflow).toContain('verify_apk_gguf "assets/tts/mili-tts-zh-suqing-q8_0.gguf" "5054688"');
  });

  it('DESIGN.md 同步 PO-1c 与权限修正（expo-notifications 承接 POST_NOTIFICATIONS）', () => {
    expect(design).toContain('PO-1c');
    expect(design).toContain('VAN-421');
    expect(design).toContain('苏晴');
    expect(design).toContain('林溪');
    expect(design).toContain('陆川');
    expect(design).toContain('<= 85 MB');
    expect(design).toContain('FOREGROUND_SERVICE_MEDIA_PLAYBACK');
    expect(design).toContain('WAKE_LOCK');
    expect(design).toContain('POST_NOTIFICATIONS');
    expect(design).toContain('expo-notifications');
    expect(design).toContain('minSdk 保持 26');
    expect(design).toContain(
      '`glint-tts` 模块 Manifest 声明 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`WAKE_LOCK`（minSdk 保持 26）',
    );
  });
});

describe('批次 18D 二次复审收口守护（BLOCKER-01/02 / MAJOR-01..07 / MINOR-02/04）', () => {
  it('章尾续播尊重手动切章与滚动暂停，先确认续播成功再切页 / 写进度', () => {
    const chapterStart = overlay.indexOf('addTtsChapterCompletedListener((event) => {');
    const chapterEnd = overlay.indexOf('addTtsVoiceDownloadProgressListener(', chapterStart);
    expect(chapterStart).toBeGreaterThan(-1);
    const block = overlay.slice(chapterStart, chapterEnd);

    // 精确章号校验与单调会话号过滤。
    expect(block).toContain('chapters[completedSlot]?.chapterIndex !== event.chapterIndex');
    expect(block).toContain('event.playbackSessionId < ttsActiveSessionIdRef.current');

    // keepUserView：手动切章脱离态 / 滚动 6 秒防劫持暂停窗口。
    expect(block).toContain('const keepUserView =');
    expect(block).toContain('ttsManualChapterDetachedRef.current ||');
    expect(block).toContain('isTtsScrollFollowPaused(scrollFollowRef.current, Date.now())');
    expect(block).toContain('keepDetached: keepUserView,');
    expect(block).toContain('chapterSlotOverride: nextSlot,');

    // 先原子续播（带来源会话号 + 章号），started 为 false 直接返回；成功后才切页 / 写进度。
    const startedIndex = block.indexOf('const started = await startTtsForCurrentChapter({');
    const guardIndex = block.indexOf('if (!started) {');
    const keepGuardIndex = block.indexOf('keepUserView ||', guardIndex);
    const sessionIndex = block.indexOf('ttsSessionChapterIndexRef.current = nextChapter.chapterIndex;');
    const switchIndex = block.indexOf('chapterSlotRef.current = nextSlot;');
    const saveIndex = block.indexOf('void queueProgressSave();');
    expect(startedIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeGreaterThan(startedIndex);
    expect(sessionIndex).toBeGreaterThan(guardIndex);
    expect(keepGuardIndex).toBeGreaterThan(sessionIndex);
    expect(switchIndex).toBeGreaterThan(keepGuardIndex);
    expect(saveIndex).toBeGreaterThan(switchIndex);

    // 续播成功分支绝不解除脱离态标记，也不误报启动失败 Toast。
    expect(block).not.toContain('ttsManualChapterDetachedRef.current = false');

    const startFn = arrowFunction('startTtsForCurrentChapter').getText(overlaySf);
    expect(startFn).toContain('const isContinuation = options?.isChapterContinuation === true;');
    expect(startFn).toContain('expectedPlaybackSessionId');
    expect(startFn).toContain('expectedSourceChapterIndex');
    expect(startFn).toContain('const pendingAttach = !isContinuation && options?.keepDetached !== true;');
    const failIndex = startFn.indexOf('if (!ok) {');
    expect(failIndex).toBeGreaterThan(-1);
    expect(startFn.slice(failIndex)).toContain('if (!isContinuation) {');
  });

  it('状态 / 定时结束监听先做书本与单调会话号过滤，快照恢复丢弃过期快照', () => {
    const stateStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const stateEnd = overlay.indexOf('addTtsProgressListener(', stateStart);
    const stateBlock = overlay.slice(stateStart, stateEnd);
    const stateGuard = stateBlock.indexOf('event.playbackSessionId < ttsActiveSessionIdRef.current');
    const stateWrite = stateBlock.indexOf('ttsStateRef.current = event.state;');
    const stateSessionWrite = stateBlock.indexOf(
      'ttsActiveSessionIdRef.current = event.playbackSessionId;',
    );
    expect(stateGuard).toBeGreaterThan(-1);
    expect(stateGuard).toBeLessThan(stateWrite);
    expect(stateSessionWrite).toBeGreaterThan(stateGuard);

    const sleepStart = overlay.indexOf('addTtsSleepTimerFinishedListener((event) => {');
    const sleepEnd = overlay.indexOf('addTtsErrorListener(', sleepStart);
    const sleepBlock = overlay.slice(sleepStart, sleepEnd);
    const bookGuard = sleepBlock.indexOf('event.bookId !== session.bookId');
    const sleepGuard = sleepBlock.indexOf(
      'event.playbackSessionId < ttsActiveSessionIdRef.current',
    );
    const clearRef = sleepBlock.indexOf('ttsSleepDeadlineMsRef.current = 0;');
    const clearTimer = sleepBlock.indexOf("ttsSleepTimerRef.current = 'off';");
    const clearRemaining = sleepBlock.indexOf('setTtsSleepRemainingMs(null);');
    const messageIndex = sleepBlock.indexOf('const message =');
    const toast = sleepBlock.indexOf('showPillToast({ message, kind:');
    expect(bookGuard).toBeGreaterThan(-1);
    expect(sleepGuard).toBeGreaterThan(bookGuard);
    expect(clearRef).toBeGreaterThan(sleepGuard);
    expect(clearTimer).toBeGreaterThan(sleepGuard);
    expect(clearRemaining).toBeGreaterThan(sleepGuard);
    expect(messageIndex).toBeGreaterThan(clearRef);
    expect(toast).toBeGreaterThan(messageIndex);

    const snapshotStart = overlay.indexOf('void getTtsPlaybackSnapshot().then((snapshot) => {');
    const snapshotEnd = overlay.indexOf('// 原生事件订阅', snapshotStart);
    const snapshotBlock = overlay.slice(snapshotStart, snapshotEnd);
    const staleGuard = snapshotBlock.indexOf(
      'snapshot.playbackSessionId < ttsActiveSessionIdRef.current',
    );
    const restoreWrite = snapshotBlock.indexOf('restoredActiveSnapshot = true;');
    expect(staleGuard).toBeGreaterThan(-1);
    expect(staleGuard).toBeLessThan(restoreWrite);

    const errorStart = overlay.indexOf('addTtsErrorListener((event) => {');
    const errorBlock = overlay.slice(errorStart, overlay.indexOf('showPillToast({', errorStart));
    expect(
      errorBlock.indexOf('event.playbackSessionId < ttsActiveSessionIdRef.current'),
    ).toBeGreaterThan(errorBlock.indexOf('event.bookId !== session.bookId'));
    expect(errorBlock).toContain('ttsActiveSessionIdRef.current !== null');
  });

  it('handleDeleteVoice 在 mountedRef 检查前落库 suqing；挂载自愈失效音色偏好', () => {
    const del = arrowFunction('handleDeleteVoice').getText(overlaySf);
    const deletedCheck = del.indexOf('if (!result.deleted)');
    const fallbackIndex = del.indexOf('const fallback = resolveVoiceDeletionFallback');
    const prefsIndex = del.indexOf("setTtsPreferences(driver, { voiceId: 'suqing' })");
    const mountedGate = del.indexOf('if (!mountedRef.current) {', prefsIndex);
    const setStateIndex = del.indexOf("setTtsVoiceId('suqing')");
    expect(deletedCheck).toBeGreaterThan(-1);
    expect(fallbackIndex).toBeGreaterThan(deletedCheck);
    expect(prefsIndex).toBeGreaterThan(fallbackIndex);
    // 偏好写回与 mountedRef 无关：在两处 mountedRef 检查之间直接写库。
    expect(del.slice(fallbackIndex, prefsIndex)).not.toContain('if (!mountedRef.current)');
    expect(mountedGate).toBeGreaterThan(prefsIndex);
    expect(setStateIndex).toBeGreaterThan(prefsIndex);
    expect(del.slice(prefsIndex, setStateIndex)).toContain('if (mountedRef.current)');

    const mountStart = overlay.indexOf('void getVoiceStatuses().then((statuses) => {');
    const mountEnd = overlay.indexOf('void getTtsPlaybackSnapshot().then((snapshot) => {', mountStart);
    const mountBlock = overlay.slice(mountStart, mountEnd);
    expect(mountBlock).toContain('healInvalidVoicePreference(ttsVoiceIdRef.current, statuses);');

    const healStart = overlay.indexOf('const healInvalidVoicePreference = (');
    const healEnd = overlay.indexOf('const driver = getMobileDatabase();', healStart);
    const healBlock = overlay.slice(healStart, healEnd);
    expect(healBlock).toContain("candidate === 'suqing'");
    expect(healBlock).toContain('isActiveTtsState(ttsStateRef.current)');
    expect(healBlock).toContain('wantedStatus?.installed === true');
    expect(healBlock).toContain('autoHealedVoice = true;');
    expect(healBlock).toContain("setTtsVoiceId('suqing')");
    expect(healBlock).toContain("setTtsPreferences(voiceDriver, { voiceId: 'suqing' })");

    const prefsStart = overlay.indexOf('void getTtsPreferences(driver)');
    const prefsBlock = overlay.slice(prefsStart, overlay.indexOf('void getVoiceStatuses().then', prefsStart));
    expect(prefsBlock).toContain(
      'healInvalidVoicePreference(preferences.voiceId, ttsVoiceStatusesRef.current);',
    );
  });

  it('下载进度监听统一识别 status === done', () => {
    const dlStart = overlay.indexOf('addTtsVoiceDownloadProgressListener((event) => {');
    const dlEnd = overlay.indexOf('addTtsSleepTimerFinishedListener(', dlStart);
    const dlBlock = overlay.slice(dlStart, dlEnd);
    expect(dlBlock).toContain("status === 'done'");
    expect(dlBlock).toContain("status === 'installed'");
  });

  it('CI workflow：minSdk 升级为硬断言并输出三项通过日志', () => {
    expect(workflow).toContain('[ "${MIN_SDK:-}" = "26" ]');
    expect(workflow).toContain('::error::minSdk expected 26, measured ${MIN_SDK:-UNKNOWN}.');
    expect(workflow).toContain('SDK assertion passed: minSdk=26, compileSdk=36, targetSdk=36.');
    expect(workflow).not.toContain('Not failing; android.minSdkVersion=26 override');
  });
});

describe('批次 18E-2：阅读器 UI / 覆盖层接线 / 高亮几何 / 行为收口守护', () => {
  it('面板打开只隐藏播控条，不改变分页 / 滚动底部预留高度（零重分页）', () => {
    expect(overlay).toContain('const reserveTtsBarSpace = !isPreview && ttsMiniBarVisible;');
    expect(overlay).toContain("const renderTtsBar = reserveTtsBarSpace && panel === 'none';");
    expect(overlay).toContain('{renderTtsBar ? (');
    expect(overlay).toContain(
      'bottomReserveHeight={reserveTtsBarSpace ? TTS_MINI_BAR_HEIGHT + 1 : 0}',
    );
    expect(overlay).toContain('reserveTtsBarSpace\n              ? { paddingBottom: 32 + TTS_MINI_BAR_HEIGHT + insets.bottom }');
  });

  it('activeChapterTtsHighlight 同章 + 非脱离守卫，滚动与分页共用同一派生值', () => {
    expect(overlay).toContain('const activeChapterTtsHighlight =');
    expect(overlay).toContain('!ttsManualDetached &&');
    expect(overlay).toContain(
      'ttsSessionChapterIndex === null || ttsSessionChapterIndex === chapter?.chapterIndex',
    );
    expect(overlay).toContain('ttsHighlight={activeChapterTtsHighlight}');
    expect(overlay).toContain('activeChapterTtsHighlight !== null &&');
    expect(overlay).toContain('activeChapterTtsHighlight.paragraphIndex === item.index');
    const renderParagraph = arrowFunction('renderParagraph').getText(overlaySf);
    expect(renderParagraph).toContain('activeChapterTtsHighlight,');
    expect(renderParagraph).not.toContain('ttsHighlight,');
  });

  it('手动切章统一辅助经 ref 同步脱离态、跟随意图与残留高亮清理', () => {
    const helperStart = overlay.indexOf(
      'syncTtsChapterDetachRef.current = (targetChapterIndex: number): void => {',
    );
    const helperEnd = overlay.indexOf('const startTtsForCurrentChapter = useCallback', helperStart);
    expect(helperStart).toBeGreaterThan(-1);
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helper = overlay.slice(helperStart, helperEnd);
    expect(helper).toContain(
      'const nextDetached = ttsSessionChapterIndexRef.current !== targetChapterIndex;',
    );
    expect(helper).toContain('ttsManualChapterDetachedRef.current = nextDetached;');
    expect(helper).toContain('setTtsManualDetached(nextDetached);');
    expect(helper).toContain('const boundSessionId =');
    expect(helper).toContain(
      "ttsStateRef.current === 'loading' ? null : ttsActiveSessionIdRef.current;",
    );
    expect(helper).toContain('markTtsFollowDetached(session.bookId, boundSessionId);');
    expect(helper).toContain('markTtsFollowAttached(session.bookId, boundSessionId);');
    expect(helper).toContain('setTtsHighlight(null);');
    expect(helper).toContain('setTtsFollowVisible(false);');
    expect(helper).toContain('scrollFollowRef.current = resumeTtsScrollFollow();');
    expect(helper).toContain("ttsLastPagedNavKeyRef.current = '';");
    expect(helper).toContain('ttsLastScrollParagraphRef.current = null;');
    expect(helper).toContain("ttsLastSaveKeyRef.current = '';");

    const goTo = arrowFunction('goToChapter').getText(overlaySf);
    expect(goTo).toContain(
      '[chapters, clearScrollRestore, effectiveTurnMode, onPanelChange, queueProgressSave]',
    );
  });

  it('挂载快照恢复：同步 ttsHighlightRef，脱离意图下直接返回不写位置不落库', () => {
    const snapshotStart = overlay.indexOf('void getTtsPlaybackSnapshot().then((snapshot) => {');
    const snapshotEnd = overlay.indexOf('// 原生事件订阅', snapshotStart);
    const snapshot = overlay.slice(snapshotStart, snapshotEnd);
    expect(snapshot).toContain('const detachedByIntent = isTtsFollowDetachedForBook(');
    expect(snapshot).toContain('ttsManualChapterDetachedRef.current = detachedByIntent;');
    expect(snapshot).toContain('setTtsManualDetached(detachedByIntent);');
    const detachedIndex = snapshot.indexOf('if (detachedByIntent) {');
    const slotWriteIndex = snapshot.indexOf('chapterSlotRef.current = restored.chapterSlot;');
    const saveIndex = snapshot.indexOf('void queueProgressSave();');
    expect(detachedIndex).toBeGreaterThan(-1);
    expect(slotWriteIndex).toBeGreaterThan(detachedIndex);
    expect(saveIndex).toBeGreaterThan(slotWriteIndex);
    const detachedBlock = snapshot.slice(detachedIndex, slotWriteIndex);
    expect(detachedBlock).toContain('ttsHighlightRef.current = null;');
    expect(detachedBlock).toContain('setTtsFollowVisible(false);');
    expect(detachedBlock).toContain('return;');
    expect(snapshot).toContain('ttsHighlightRef.current = restoredHighlight;');
    expect(snapshot).toContain('setTtsHighlight(restoredHighlight);');
    expect(snapshot).toContain('setTtsSessionChapterIndex(Math.floor(snapshot.chapterIndex));');
  });

  it('进度监听始终同步会话章号，并有无条件脱离态硬守卫', () => {
    const progressStart = overlay.indexOf('addTtsProgressListener((event) => {');
    const progressEnd = overlay.indexOf('addTtsChapterCompletedListener(', progressStart);
    const progressBlock = overlay.slice(progressStart, progressEnd);
    const sessionSyncIndex = progressBlock.indexOf('ttsSessionChapterIndexRef.current = event.chapterIndex;');
    const stateSyncIndex = progressBlock.indexOf('setTtsSessionChapterIndex((previous) =>');
    const detachedGuardIndex = progressBlock.indexOf('if (ttsManualChapterDetachedRef.current) {');
    const highlightIndex = progressBlock.indexOf('const highlight: TtsActiveHighlight = {');
    expect(sessionSyncIndex).toBeGreaterThan(-1);
    expect(stateSyncIndex).toBeGreaterThan(sessionSyncIndex);
    expect(detachedGuardIndex).toBeGreaterThan(stateSyncIndex);
    expect(highlightIndex).toBeGreaterThan(detachedGuardIndex);
  });

  it('requestExit 登记退出保存屏障并在 finally 释放，仍不调用 stopPlayback', () => {
    const requestExit = arrowFunction('requestExit').getText(overlaySf);
    expect(requestExit).toContain('markReaderExitingForTts(session.bookId, exitSaveBarrier);');
    expect(requestExit).toContain('exitSaveGate.resolve?.();');
    expect(requestExit).toContain('clearReaderExitingForTts(session.bookId);');
    expect(requestExit).toContain('} finally {');
    expect(requestExit).not.toContain('stopPlayback');
    const closedIndex = requestExit.indexOf('closedRef.current = true;');
    const markIndex = requestExit.indexOf('markReaderExitingForTts(');
    expect(markIndex).toBeGreaterThan(closedIndex);
    expect(requestExit).toMatch(/await flushSeconds\(\);\s*await queueProgressSave\(\);/);
  });

  it('章尾续播在阅读器退出时让给应用根，并收口单 Toast / 界面更新护栏', () => {
    const chapterStart = overlay.indexOf('addTtsChapterCompletedListener((event) => {');
    const chapterEnd = overlay.indexOf('addTtsVoiceDownloadProgressListener(', chapterStart);
    const chapterBlock = overlay.slice(chapterStart, chapterEnd);
    const bookGuard = chapterBlock.indexOf('if (event.bookId !== session.bookId) {');
    const closedGuard = chapterBlock.indexOf('if (closedRef.current) {');
    expect(bookGuard).toBeGreaterThan(-1);
    expect(closedGuard).toBeGreaterThan(bookGuard);
    expect(chapterBlock).toContain('if (!event.stoppedBySleepTimer) {');
    expect(chapterBlock).toContain("showPillToast({ message: '全书已朗读完毕', kind: 'poke' });");
    expect(chapterBlock).toContain('setTtsSessionChapterIndex(nextChapter.chapterIndex);');
    expect(chapterBlock).toContain('inheritTtsFollowIntentSession(');
    expect(chapterBlock).toContain('if (mountedRef.current && !closedRef.current) {');
    expect(chapterBlock).not.toContain('saveReaderProgress(');
    expect(overlay).toContain(
      "event.mode === 'end_of_chapter' ? '本章已播完，听书已结束' : '定时听书已暂停'",
    );
  });

  it('睡眠定时是纯会话态：不读写 app_meta，选择定时携带会话号并等待原生确认', () => {
    expect(overlay).not.toContain('preferences.sleepTimer');
    expect(overlay).not.toContain('setTtsPreferences(driver, { sleepTimer');
    const sleepFn = arrowFunction('handleSelectSleepTimer').getText(overlaySf);
    expect(sleepFn).toContain('const opSeq = (ttsSleepOpSeqRef.current += 1);');
    expect(sleepFn).toContain(
      'await setNativeTtsSleepTimer(preset, minutes, ttsActiveSessionIdRef.current)',
    );
    expect(sleepFn).toContain('if (opSeq !== ttsSleepOpSeqRef.current) {');
    expect(sleepFn).toContain('定时关闭没有设置成功，请稍后再试');
    expect(sleepFn).toContain('开始听书后可设置定时关闭');
    expect(sleepFn).toContain('const remainingMs = minutes * 60 * 1000;');
    expect(sleepFn).toContain('ttsSleepDeadlineMsRef.current = Date.now() + remainingMs;');
    expect(sleepFn).toContain('ttsSleepDeadlineMsRef.current = 0;');
  });

  it('语速切换携带会话号等待原生确认，并按操作序号丢弃过期结果', () => {
    const speedFn = arrowFunction('handleSelectSpeed').getText(overlaySf);
    expect(speedFn).toContain('const opSeq = (ttsSpeedOpSeqRef.current += 1);');
    expect(speedFn).toContain('await setNativeTtsSpeed(speed, ttsActiveSessionIdRef.current)');
    expect(speedFn).toContain('if (opSeq !== ttsSpeedOpSeqRef.current) {');
    expect(speedFn).toContain('语速切换没有成功，请稍后再试');
    const okGuardIndex = speedFn.indexOf('if (ok !== true) {');
    const commitIndex = speedFn.indexOf('ttsSpeedRef.current = speed;', okGuardIndex);
    expect(okGuardIndex).toBeGreaterThan(-1);
    expect(commitIndex).toBeGreaterThan(okGuardIndex);
  });

  it('跨书状态隔离：另一本书接管时复位本阅读器听书态且不覆盖本书音色 / 语速', () => {
    const stateStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const stateEnd = overlay.indexOf('addTtsProgressListener(', stateStart);
    const stateBlock = overlay.slice(stateStart, stateEnd);
    const otherIndex = stateBlock.indexOf('const isOtherBook =');
    const wasIndex = stateBlock.indexOf('const wasThisBook');
    expect(otherIndex).toBeGreaterThan(-1);
    expect(wasIndex).toBeGreaterThan(otherIndex);
    const otherBlock = stateBlock.slice(
      stateBlock.indexOf('if (isOtherBook) {'),
      stateBlock.indexOf('ttsStateRef.current = event.state;'),
    );
    expect(otherBlock).toContain("ttsStateRef.current = 'idle';");
    expect(otherBlock).toContain("setTtsState('idle');");
    expect(otherBlock).toContain('setTtsHighlight(null);');
    expect(otherBlock).toContain('setTtsMiniBarVisible(false);');
    expect(otherBlock).toContain('setTtsManualDetached(false);');
    expect(otherBlock).toContain('setTtsSessionChapterIndex(null);');
    expect(otherBlock).toContain('setTtsSleepRemainingMs(null);');
    expect(otherBlock).not.toContain('normalizeTtsVoiceId');
    expect(otherBlock).not.toContain('normalizeTtsSpeed');
    expect(otherBlock).toContain('return;');
    expect(stateBlock).toContain('clearTtsFollowIntent(session.bookId);');
  });

  it('loading 态防重入、具体错误 Toast 优先于通用启动失败提示', () => {
    const toggleFn = arrowFunction('handleToggleTtsPlayPause').getText(overlaySf);
    expect(toggleFn).toContain("if (state === 'loading') {");
    expect(overlay).toContain('ttsErrorEventSeqRef.current += 1;');
    const startFn = arrowFunction('startTtsForCurrentChapter').getText(overlaySf);
    expect(startFn).toContain('const errorSeqAtStart = ttsErrorEventSeqRef.current;');
    expect(startFn).toContain('if (ttsErrorEventSeqRef.current === errorSeqAtStart) {');
    expect(startFn).toContain('markTtsFollowAttached(session.bookId, ttsActiveSessionIdRef.current);');
    expect(startFn).toContain(
      'inheritTtsFollowIntentSession(session.bookId, options.expectedPlaybackSessionId, null);',
    );
  });

  it('删除在用音色回退苏晴时弹一条温和提示；下载同步防重入', () => {
    const del = arrowFunction('handleDeleteVoice').getText(overlaySf);
    expect(del).toContain('const deletedName = resolveVoiceSpec(voiceId).name;');
    expect(del).toContain('已删除${deletedName}，已切回苏晴');

    const download = arrowFunction('handleDownloadVoice').getText(overlaySf);
    expect(download).toContain('if (ttsDownloadingVoicesRef.current.has(voiceId)) {');
    expect(download).toContain('ttsDownloadingVoicesRef.current.add(voiceId);');
    expect(download).toContain('ttsDownloadingVoicesRef.current.delete(voiceId);');
    expect(download).toContain('.finally(() => {');
    const row = arrowFunction('handleVoiceRowPress').getText(overlaySf);
    expect(row).toContain(
      'if (ttsDownloadingVoicesRef.current.has(voiceId) || status?.downloading === true) {',
    );
  });

  it('听书面板展示真实在播章名（脱离态也不误显示当前阅读章）', () => {
    expect(overlay).toContain('const ttsPlayingChapterLabel =');
    expect(overlay).toContain('chapters.find((item) => item.chapterIndex === ttsSessionChapterIndex)');
    expect(overlay).toContain('chapterLabel={ttsPlayingChapterLabel}');
  });

  it('ReaderTtsComponents：暖纸错误文字用主题 token、transportMainHit 52dp、下载中禁用主点击', () => {
    expect(components).toContain(
      "return theme.key === 'night' ? darkColors.warning : theme.evidenceInk;",
    );
    expect(components).not.toContain('lightColors');
    expect(components).toMatch(/transportMainHit: \{\s*width: TTS_TOUCH \+ 12,\s*height: 52,/);
    expect(components).toContain('disabled={downloading}');
    expect(components).toContain('accessibilityState={{ selected, disabled: downloading }}');
    expect(components).toContain('正在下载${spec.name} ${percent}%');
    expect(components).toContain('重试下载${spec.name}');
    expect(components).toContain('下载音色${spec.name}');
    expect(components).toContain('选择音色${spec.name}');
    expect(components).toContain('朗读中断 · 点此重试');
    expect(components).toContain("'正在准备朗读'");
    expect(components).not.toContain('optionDim');
    expect(components).not.toContain('opacity: 0.55');
    expect(components).toContain('dimmed ? theme.ink2 : theme.ink');
  });
});

describe('批次 18F：三角色回归精准收口守护（面板 / 浮标 / 错误态）', () => {
  it('P1-1：脱离态滚动不误弹跟随浮标', () => {
    const drag = arrowFunction('handleScrollBeginDrag').getText(overlaySf);
    expect(drag).toContain('ttsMiniBarVisibleRef.current &&');
    expect(drag).toContain("ttsStateRef.current === 'playing' &&");
    expect(drag).toContain('!ttsManualChapterDetachedRef.current');
  });

  it('P2-1：播控条错误态直接重试，面板错误态给出明确提示', () => {
    const miniBarStart = components.indexOf('export function ReaderTtsMiniBar(');
    const miniBarEnd = components.indexOf('export function ReaderTtsFollowPill(');
    const miniBar = components.slice(miniBarStart, miniBarEnd);
    expect(miniBar).toContain("const isError = state === 'error';");
    expect(miniBar).toContain('onPress={isError ? onTogglePlay : onOpenPanel}');
    expect(miniBar).toContain("isError ? '重新开始朗读' : '打开听书控制'");
    expect(miniBar).toContain("'点此重新开始朗读'");
    expect(miniBar).toContain('color: isError ? warningColor : theme.ink');

    const panelStart = components.indexOf('export function ReaderTtsPanel(');
    const panelBlock = components.slice(panelStart);
    expect(panelBlock).toContain("state === 'error' ? (");
    expect(panelBlock).toContain('朗读中断，点下方播放键重试');
    expect(panelBlock).toContain('color: warningColor, marginTop: 4');
  });

  it('P1-2：面板脱离态快捷操作条与覆盖层接线', () => {
    expect(components).toContain('readonly detached?: boolean;');
    expect(components).toContain('readonly onJumpToPlayingChapter?: () => void;');
    expect(components).toContain('readonly onStartHere?: () => void;');
    const panelStart = components.indexOf('export function ReaderTtsPanel(');
    const panelBlock = components.slice(panelStart);
    expect(panelBlock).toContain('detached === true &&');
    expect(panelBlock).toContain('hasActiveTtsSession &&');
    expect(panelBlock).toContain('正在看其他章节，后台仍在继续朗读');
    expect(panelBlock).toContain('回到朗读章');
    expect(panelBlock).toContain('改听本章');
    expect(panelBlock).toContain('accessibilityLabel="回到正在朗读的章节"');
    expect(panelBlock).toContain('accessibilityLabel="改从当前阅读章节开始朗读"');
    expect(panelBlock).toContain('styles.detachedBanner');
    expect(panelBlock).toContain('styles.detachedButton');

    expect(overlay).toContain('detached={ttsManualDetached}');
    expect(overlay).toContain('onJumpToPlayingChapter={handleJumpToTtsPlayingChapter}');
    expect(overlay).toContain('onStartHere={handleStartTtsFromCurrentChapter}');
    const jump = arrowFunction('handleJumpToTtsPlayingChapter').getText(overlaySf);
    expect(jump).toContain('if (isPreview)');
    expect(jump).toContain('scrollFollowRef.current = resumeTtsScrollFollow();');
    expect(jump).toContain('ttsManualChapterDetachedRef.current = false;');
    expect(jump).toContain('setTtsManualDetached(false);');
    expect(jump).toContain('markTtsFollowAttached(');
    expect(jump).toContain('resolveChapterSlotIndex(chapters, playingChapterIndex)');
    expect(jump).toContain('goToChapter(playingSlot);');
    expect(jump).toContain("updatePanel('none');");
    expect(jump).toContain('void getTtsPlaybackSnapshot().then((snapshot) => {');
    expect(jump).toContain('resolveRestoredTtsPosition(chapters, snapshot)');
    expect(jump).toContain('snapshot.sentenceUtf16End > snapshot.sentenceUtf16Start');
    expect(jump).toContain('setTtsHighlight(restoredHighlight);');
    expect(jump).toContain('setPagedNavigation({');
    expect(jump).toContain('scrollToIndex({');
    expect(jump).toContain('void queueProgressSave();');
    expect(jump).not.toContain('saveReaderProgress(');
    expect(jump).toContain('isPagedTurnMode(effectiveTurnMode)');
    expect(jump).not.toContain('turnModeRef.current');

    const startHere = arrowFunction('handleStartTtsFromCurrentChapter').getText(overlaySf);
    expect(startHere).toContain('if (isPreview)');
    expect(startHere).toContain("updatePanel('none');");
    expect(startHere).toContain('void startTtsForCurrentChapter();');
  });

  it('P2-3：错误态清高亮、活跃态门禁与播控条显隐引用同步', () => {
    const activeStart = overlay.indexOf('const activeChapterTtsHighlight =');
    const activeBlock = overlay.slice(activeStart, activeStart + 500);
    expect(activeBlock).toContain('!ttsManualDetached &&');
    expect(activeBlock).toContain("(ttsState === 'playing' || ttsState === 'paused') &&");
    expect(activeBlock).toContain('ttsHighlight !== null &&');
    const detachedIndex = activeBlock.indexOf('!ttsManualDetached &&');
    const stateIndex = activeBlock.indexOf("(ttsState === 'playing' || ttsState === 'paused') &&");
    const highlightIndex = activeBlock.indexOf('ttsHighlight !== null &&');
    expect(stateIndex).toBeGreaterThan(detachedIndex);
    expect(highlightIndex).toBeGreaterThan(stateIndex);

    const stateStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const stateEnd = overlay.indexOf('addTtsProgressListener(', stateStart);
    const stateBlock = overlay.slice(stateStart, stateEnd);
    expect(stateBlock).toContain("if (event.state === 'error') {");
    const errorIndex = stateBlock.indexOf("if (event.state === 'error') {");
    const errorBlock = stateBlock.slice(errorIndex, errorIndex + 300);
    expect(errorBlock).toContain('ttsHighlightRef.current = null;');
    expect(errorBlock).toContain('setTtsHighlight(null);');
    expect(errorBlock).toContain('setTtsFollowVisible(false);');
    expect(stateBlock).toContain('ttsMiniBarVisibleRef.current = true;');
    expect(stateBlock).toContain('setTtsMiniBarVisible(true);');
  });
});

describe('批次 18F：三角色回归精准收口守护（状态机 / 清理 / 竞态）', () => {
  it('P2-4：加载态会话章号同步更新，启动失败回滚乐观章号', () => {
    const stateStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const stateEnd = overlay.indexOf('addTtsProgressListener(', stateStart);
    const stateBlock = overlay.slice(stateStart, stateEnd);
    expect(stateBlock).toContain('const nextChapterIdx = Math.floor(event.chapterIndex);');
    expect(stateBlock).toContain('ttsSessionChapterIndexRef.current = nextChapterIdx;');
    expect(stateBlock).toContain('setTtsSessionChapterIndex((previous) =>');

    const startFn = arrowFunction('startTtsForCurrentChapter').getText(overlaySf);
    const awaitIndex = startFn.indexOf('const ok = await startPlayback(payload);');
    expect(awaitIndex).toBeGreaterThan(-1);
    const beforeStart = startFn.slice(0, awaitIndex);
    expect(beforeStart).toContain(
      'const prevSessionChapterIndex = ttsSessionChapterIndexRef.current;',
    );
    expect(beforeStart).toContain(
      'ttsSessionChapterIndexRef.current = chapter.chapterIndex;',
    );
    expect(beforeStart).toContain('setTtsSessionChapterIndex(chapter.chapterIndex);');
    const afterStart = startFn.slice(awaitIndex);
    expect(afterStart).toContain(
      'ttsSessionChapterIndexRef.current = prevSessionChapterIndex;',
    );
    expect(afterStart).toContain('setTtsSessionChapterIndex(prevSessionChapterIndex);');
  });

  it('P2-5：退出 / 停播 / 新播彻底清理 6 秒滚动暂停窗口', () => {
    const exit = arrowFunction('handleExitTts').getText(overlaySf);
    expect(exit).toContain('clearTimeout(scrollFollowTimerRef.current);');
    expect(exit).toContain('scrollFollowTimerRef.current = null;');
    expect(exit).toContain('scrollFollowRef.current = resumeTtsScrollFollow();');
    expect(exit).toContain("ttsLastPagedNavKeyRef.current = '';");
    expect(exit).toContain('ttsLastScrollParagraphRef.current = null;');
    expect(exit).toContain("ttsLastSaveKeyRef.current = '';");

    const stateStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const stateEnd = overlay.indexOf('addTtsProgressListener(', stateStart);
    const stateBlock = overlay.slice(stateStart, stateEnd);
    const stoppedIndex = stateBlock.indexOf("if (event.state === 'stopped' || event.state === 'idle') {");
    expect(stoppedIndex).toBeGreaterThan(-1);
    const stoppedBlock = stateBlock.slice(stoppedIndex);
    expect(stoppedBlock).toContain('clearTimeout(scrollFollowTimerRef.current);');
    expect(stoppedBlock).toContain('scrollFollowRef.current = resumeTtsScrollFollow();');
    expect(stoppedBlock).toContain("ttsLastPagedNavKeyRef.current = '';");
    expect(stoppedBlock).toContain('ttsLastScrollParagraphRef.current = null;');
    expect(stoppedBlock).toContain("ttsLastSaveKeyRef.current = '';");

    const startFn = arrowFunction('startTtsForCurrentChapter').getText(overlaySf);
    const pendingAttachIndex = startFn.indexOf('if (pendingAttach) {');
    expect(pendingAttachIndex).toBeGreaterThan(-1);
    const pendingAttachBlock = startFn.slice(
      pendingAttachIndex,
      startFn.indexOf('const ok = await startPlayback(payload);'),
    );
    expect(pendingAttachBlock).toContain('clearTimeout(scrollFollowTimerRef.current);');
    expect(pendingAttachBlock).toContain('scrollFollowRef.current = resumeTtsScrollFollow();');
    expect(pendingAttachBlock).toContain('ttsHighlightRef.current = null;');
    expect(pendingAttachBlock).toContain('setTtsHighlight(null);');
    expect(pendingAttachBlock).toContain('setTtsFollowVisible(false);');
    expect(pendingAttachBlock).toContain("ttsLastPagedNavKeyRef.current = '';");
    expect(pendingAttachBlock).toContain('ttsLastScrollParagraphRef.current = null;');
    expect(pendingAttachBlock).toContain("ttsLastSaveKeyRef.current = '';");
    // 18G：切听确认成功后同样清理滚动暂停窗口与高亮缓存。
    const okBlock = startFn.slice(startFn.indexOf('const ok = await startPlayback(payload);'));
    expect(okBlock).toContain('clearTimeout(scrollFollowTimerRef.current);');
    expect(okBlock).toContain('scrollFollowRef.current = resumeTtsScrollFollow();');
    expect(okBlock).toContain('ttsHighlightRef.current = null;');
    expect(okBlock).toContain('setTtsHighlight(null);');
    expect(okBlock).toContain('setTtsFollowVisible(false);');
    expect(okBlock).toContain("ttsLastPagedNavKeyRef.current = '';");
    expect(okBlock).toContain('ttsLastScrollParagraphRef.current = null;');
    expect(okBlock).toContain("ttsLastSaveKeyRef.current = '';");
  });

  it('V3-02：末章自然播完按会话号 + 章号 + 宽限态条件停播收尾', () => {
    const chapterStart = overlay.indexOf('addTtsChapterCompletedListener((event) => {');
    const chapterEnd = overlay.indexOf('addTtsVoiceDownloadProgressListener(', chapterStart);
    const chapterBlock = overlay.slice(chapterStart, chapterEnd);
    const nextNullIndex = chapterBlock.indexOf('if (nextSlot === null) {');
    const toastIndex = chapterBlock.indexOf("showPillToast({ message: '全书已朗读完毕', kind: 'poke' });");
    const stopIndex = chapterBlock.indexOf('void stopTtsIfChapterEndGrace(', nextNullIndex);
    expect(nextNullIndex).toBeGreaterThan(-1);
    expect(toastIndex).toBeGreaterThan(nextNullIndex);
    expect(stopIndex).toBeGreaterThan(toastIndex);
    const stopBlock = chapterBlock.slice(toastIndex, stopIndex + 80);
    expect(stopBlock).toContain('if (ttsBookIdRef.current === session.bookId) {');
    expect(stopBlock).toContain('typeof event.playbackSessionId === \'number\'');
    expect(stopBlock).toContain('event.playbackSessionId > 0');
    expect(stopBlock).toContain(
      'void stopTtsIfChapterEndGrace(event.playbackSessionId, event.chapterIndex);',
    );
    expect(chapterBlock).not.toContain('void stopPlayback();');
  });

  it('V3-07：卸载清理退出标记，requestExit finally 仅在已卸载时清除', () => {
    const unmountStart = overlay.indexOf('mountedRef.current = true;');
    expect(unmountStart).toBeGreaterThan(-1);
    const unmountBlock = overlay.slice(unmountStart, unmountStart + 900);
    const mountedFalse = unmountBlock.indexOf('mountedRef.current = false;');
    const clearIndex = unmountBlock.indexOf('clearReaderExitingForTts(session.bookId);');
    expect(mountedFalse).toBeGreaterThan(-1);
    expect(clearIndex).toBeGreaterThan(mountedFalse);

    const requestExit = arrowFunction('requestExit').getText(overlaySf);
    expect(requestExit).toMatch(
      /} finally \{\s*exitSaveGate\.resolve\?\.\(\);\s*if \(!mountedRef\.current\) \{\s*clearReaderExitingForTts\(session\.bookId\);\s*\}\s*\}/,
    );
  });

  it('V3-05：useBackgroundTts 经纯函数协调跨书归属，乱序旧事件不误清当前书意图', () => {
    const hook = readRepo('apps/mobile/src/tts/use-background-tts.ts');
    expect(hook).toContain('let ownership: BackgroundTtsBookOwnership = { bookId: null, sessionId: null };');
    expect(hook).toContain('const reconciled = reconcileBackgroundTtsBookOwnership(ownership, event);');
    expect(hook).toContain('if (reconciled.clearBookId !== null) {');
    expect(hook).toContain('clearTtsFollowIntent(reconciled.clearBookId);');
    expect(hook).toContain('ownership = reconciled.ownership;');
    expect(hook).not.toContain('lastActiveBookId');
    // 时长排空仍覆盖 paused / stopped / idle / error，不被过期会话号拦截。
    expect(hook).toContain("event.state === 'paused' ||");
    expect(hook).toContain("event.state === 'stopped' ||");
    expect(hook).toContain("event.state === 'idle' ||");
    expect(hook).toContain("event.state === 'error'");
    expect(hook).toContain('void flushAll();');
  });
});

describe('批次 18G：A+B 精简包精准收口守护（一：MAJOR-02 / MAJOR-03 / MAJOR-04）', () => {
  it('MAJOR-02：切听三阶段事务，确认新会话前不解除脱离，在途屏蔽旧会话进度与旧活跃态', () => {
    const startFn = arrowFunction('startTtsForCurrentChapter').getText(overlaySf);
    const awaitIndex = startFn.indexOf('const ok = await startPlayback(payload);');
    expect(awaitIndex).toBeGreaterThan(-1);
    const beforeStart = startFn.slice(0, awaitIndex);
    expect(beforeStart).not.toContain('ttsManualChapterDetachedRef.current = false');
    expect(beforeStart).not.toContain('setTtsManualDetached(false)');
    expect(beforeStart).not.toContain('markTtsFollowAttached(');
    expect(beforeStart).toContain(
      'const pendingAttach = !isContinuation && options?.keepDetached !== true;',
    );
    expect(beforeStart).toContain('startOpSeq = (ttsStartOpSeqRef.current += 1);');
    expect(beforeStart).toContain('ttsJumpOpSeqRef.current += 1;');
    expect(beforeStart).toContain('ttsPendingAttachChapterRef.current = chapter.chapterIndex;');
    expect(beforeStart).toContain('ttsSwitchingFromSessionRef.current = prevActiveSessionId ?? 0;');
    expect(startFn).not.toContain('const prevDetached = ttsManualChapterDetachedRef.current;');
    expect(startFn).not.toContain('void prevDetached;');

    const progressStart = overlay.indexOf('addTtsProgressListener((event) => {');
    const progressEnd = overlay.indexOf('addTtsChapterCompletedListener(', progressStart);
    const progressBlock = overlay.slice(progressStart, progressEnd);
    const switchGuardIndex = progressBlock.indexOf('ttsSwitchingFromSessionRef.current !== null &&');
    const sessionChapterIndex = progressBlock.indexOf(
      'ttsSessionChapterIndexRef.current = event.chapterIndex;',
    );
    expect(switchGuardIndex).toBeGreaterThan(-1);
    expect(sessionChapterIndex).toBeGreaterThan(switchGuardIndex);
    expect(progressBlock).toContain(
      'event.playbackSessionId <= ttsSwitchingFromSessionRef.current',
    );
    expect(progressBlock).toContain('ttsSwitchingFromSessionRef.current = null;');

    const stateStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const stateEnd = overlay.indexOf('addTtsProgressListener(', stateStart);
    const stateBlock = overlay.slice(stateStart, stateEnd);
    const stateSwitchGuard = stateBlock.indexOf(
      'event.playbackSessionId <= ttsSwitchingFromSessionRef.current',
    );
    const stateWrite = stateBlock.indexOf('ttsStateRef.current = event.state;');
    expect(stateSwitchGuard).toBeGreaterThan(-1);
    expect(stateSwitchGuard).toBeLessThan(stateWrite);
    expect(stateBlock).toContain('(ttsSwitchingFromSessionRef.current === null ||');
    expect(stateBlock).toContain('event.playbackSessionId > ttsSwitchingFromSessionRef.current) &&');
    expect(stateBlock).toContain('markTtsFollowAttached(session.bookId, event.playbackSessionId);');
  });

  it('MAJOR-03：启动失败完整保留原脱离意图；确认成功后才提交解除脱离', () => {
    const startFn = arrowFunction('startTtsForCurrentChapter').getText(overlaySf);
    const failIndex = startFn.indexOf('if (!ok) {');
    const okBranchIndex = startFn.indexOf(
      'if (pendingAttach && startOpSeq === ttsStartOpSeqRef.current) {',
      startFn.indexOf('return false;', failIndex),
    );
    expect(failIndex).toBeGreaterThan(-1);
    expect(okBranchIndex).toBeGreaterThan(failIndex);
    const failBlock = startFn.slice(failIndex, okBranchIndex);
    expect(failBlock).toContain('ttsSwitchingFromSessionRef.current = null;');
    expect(failBlock).toContain('ttsPendingAttachChapterRef.current = null;');
    expect(failBlock).not.toContain('ttsManualChapterDetachedRef.current = false');
    expect(failBlock).not.toContain('setTtsManualDetached(false)');
    expect(failBlock).not.toContain('markTtsFollowAttached(');
    const okBlock = startFn.slice(okBranchIndex);
    expect(okBlock).toContain('ttsPendingAttachChapterRef.current === chapter.chapterIndex &&');
    expect(okBlock).toContain('chapterSlotRef.current === slot');
    expect(okBlock).toContain('ttsManualChapterDetachedRef.current = false;');
    expect(okBlock).toContain('setTtsManualDetached(false);');
    expect(okBlock).toContain(
      'markTtsFollowAttached(session.bookId, ttsActiveSessionIdRef.current);',
    );
    expect(okBlock.indexOf('ttsManualChapterDetachedRef.current = false;')).toBeGreaterThan(
      okBlock.indexOf('ttsPendingAttachChapterRef.current === chapter.chapterIndex &&'),
    );

    const helperStart = overlay.indexOf(
      'syncTtsChapterDetachRef.current = (targetChapterIndex: number): void => {',
    );
    const helperEnd = overlay.indexOf('const startTtsForCurrentChapter = useCallback', helperStart);
    const helper = overlay.slice(helperStart, helperEnd);
    expect(helper).toContain('ttsJumpOpSeqRef.current += 1;');
    expect(helper).toContain('ttsPendingAttachChapterRef.current = null;');
    expect(helper).toContain('ttsPendingAttachChapterRef.current !== targetChapterIndex');

    const exit = arrowFunction('handleExitTts').getText(overlaySf);
    expect(exit).toContain('ttsSwitchingFromSessionRef.current = null;');
    expect(exit).toContain('ttsPendingAttachChapterRef.current = null;');
    expect(exit).toContain('ttsJumpOpSeqRef.current += 1;');

    const stateStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const stateEnd = overlay.indexOf('addTtsProgressListener(', stateStart);
    const stateBlock = overlay.slice(stateStart, stateEnd);
    const stoppedIndex = stateBlock.indexOf(
      "if (event.state === 'stopped' || event.state === 'idle') {",
    );
    const stoppedBlock = stateBlock.slice(stoppedIndex, stoppedIndex + 400);
    expect(stoppedBlock).toContain('ttsSwitchingFromSessionRef.current = null;');
    expect(stoppedBlock).toContain('ttsPendingAttachChapterRef.current = null;');
    expect(stoppedBlock).toContain('ttsJumpOpSeqRef.current += 1;');
  });

  it('MAJOR-04：末章自然播完走带原生条件的 stopTtsIfChapterEndGrace', () => {
    expect(overlay).toContain('stopTtsIfChapterEndGrace,');
    expect(ttsModuleIndex).toContain('export async function stopTtsIfChapterEndGrace(');
    expect(ttsModuleIndex).toContain('native.stopIfChapterEndGrace(');
    const chapterStart = overlay.indexOf('addTtsChapterCompletedListener((event) => {');
    const chapterEnd = overlay.indexOf('addTtsVoiceDownloadProgressListener(', chapterStart);
    const chapterBlock = overlay.slice(chapterStart, chapterEnd);
    const nextNullIndex = chapterBlock.indexOf('if (nextSlot === null) {');
    const nextReturn = chapterBlock.indexOf('return;', nextNullIndex);
    const nextNullBlock = chapterBlock.slice(nextNullIndex, nextReturn);
    expect(nextNullBlock).toContain(
      'void stopTtsIfChapterEndGrace(event.playbackSessionId, event.chapterIndex);',
    );
    expect(nextNullBlock).not.toContain('stopPlayback()');
  });
});

describe('批次 18G：A+B 精简包精准收口守护（二：MINOR-01 / MINOR-02 / MINOR-04 / MINOR-05）', () => {
  const coordinatorSource = readRepo('apps/mobile/src/tts/background-tts-coordinator.ts');
  const hookSource = readRepo('apps/mobile/src/tts/use-background-tts.ts');

  it('MINOR-01：回到朗读章先读快照一次性落位，仅降级才显式 goToChapter', () => {
    const jump = arrowFunction('handleJumpToTtsPlayingChapter').getText(overlaySf);
    expect(jump).toContain('const jumpOpSeq = (ttsJumpOpSeqRef.current += 1);');
    const snapshotIndex = jump.indexOf('void getTtsPlaybackSnapshot().then((snapshot) => {');
    const goToIndex = jump.indexOf('goToChapter(playingSlot);');
    expect(snapshotIndex).toBeGreaterThan(-1);
    expect(goToIndex).toBeGreaterThan(snapshotIndex);
    expect(jump).toContain(
      'if (!mountedRef.current || closedRef.current || jumpOpSeq !== ttsJumpOpSeqRef.current) {',
    );
    expect(jump).toContain('clearScrollRestore();');
    expect(jump).toContain('chapterSlotRef.current = restored.chapterSlot;');
    expect(jump).toContain('setChapterSlot(restored.chapterSlot);');
    expect(jump).toContain('setParagraphIndex(restored.paragraphIndex);');
    expect(jump.match(/void queueProgressSave\(\)/g)?.length ?? 0).toBe(1);
    const rafIndex = jump.indexOf('requestAnimationFrame(() => {');
    expect(rafIndex).toBeGreaterThan(-1);
    const rafBlock = jump.slice(rafIndex, rafIndex + 700);
    expect(rafBlock).toContain('!mountedRef.current ||');
    expect(rafBlock).toContain('closedRef.current ||');
    expect(rafBlock).toContain('jumpOpSeq !== ttsJumpOpSeqRef.current ||');
    expect(rafBlock).toContain('ttsManualChapterDetachedRef.current ||');
    expect(rafBlock).toContain('chapterSlotRef.current !== targetChapterSlot');
    expect(jump).toContain(
      'if (!isActiveTtsState(ttsStateRef.current) || ttsBookIdRef.current !== session.bookId) {',
    );
    expect(jump).not.toContain('turnModeRef.current');
    expect(jump).not.toContain('saveReaderProgress(');
  });

  it('MINOR-02：手动拖动作废尚未执行的跳转 rAF 回调', () => {
    const drag = arrowFunction('handleScrollBeginDrag').getText(overlaySf);
    const seqIndex = drag.indexOf('ttsJumpOpSeqRef.current += 1;');
    expect(seqIndex).toBeGreaterThan(-1);
    expect(seqIndex).toBeLessThan(drag.indexOf('restoreControllerRef.current !== null'));
  });

  it('MINOR-04：纯函数归属协调 + 根 Hook 接线', () => {
    expect(coordinatorSource).toContain('export function reconcileBackgroundTtsBookOwnership(');
    expect(coordinatorSource).toContain('clearBookId: string | null;');
    expect(coordinatorSource).toContain('eventSessionId < prev.sessionId');
    expect(hookSource).toContain('reconcileBackgroundTtsBookOwnership(ownership, event)');
    expect(hookSource).toContain('clearTtsFollowIntent(reconciled.clearBookId)');
    expect(hookSource).not.toContain('lastActiveBookId');
  });

  it('MINOR-05：上下句按钮禁用口径与脱离态三态文案', () => {
    const miniBarStart = components.indexOf('export function ReaderTtsMiniBar(');
    const miniBarEnd = components.indexOf('export function ReaderTtsFollowPill(');
    const miniBar = components.slice(miniBarStart, miniBarEnd);
    expect(miniBar).toContain("const canStepSentence = playing || state === 'paused';");
    expect(miniBar).toContain('disabled={!canStepSentence}');
    expect(miniBar).toContain('accessibilityState={{ disabled: !canStepSentence }}');
    expect(miniBar).toContain('color={canStepSentence ? theme.ink : theme.ink2}');

    const panelStart = components.indexOf('export function ReaderTtsPanel(');
    const panelBlock = components.slice(panelStart);
    expect(panelBlock).toContain("const canStepSentence = playing || state === 'paused';");
    expect(panelBlock).toContain('const detachedCaption = playing');
    expect(panelBlock).toContain("'正在看其他章节，后台仍在继续朗读'");
    expect(panelBlock).toContain("'正在看其他章节，正在准备朗读'");
    expect(panelBlock).toContain("'正在看其他章节，朗读已暂停'");
    expect(panelBlock).toContain('{detachedCaption}');
    expect(panelBlock).toContain('disabled={!canStepSentence}');
    expect(panelBlock).toContain('accessibilityState={{ disabled: !canStepSentence }}');
    expect(panelBlock).toContain('color={canStepSentence ? theme.ink : theme.ink2}');
    expect(components.match(/disabled=\{!canStepSentence\}/g)?.length ?? 0).toBe(3);
    expect(
      components.match(/accessibilityState=\{\{ disabled: !canStepSentence \}\}/g)?.length ?? 0,
    ).toBe(3);
    expect(
      components.match(/color=\{canStepSentence \? theme\.ink : theme\.ink2\}/g)?.length ?? 0,
    ).toBe(3);
  });
});

describe('批次 18H：Astra 复审最终定点收口守护（F-04 / F-05）', () => {
  it('F-04：切听解除脱离仅在原生确认 playing / paused 后提交，loading 不提前解除', () => {
    const stateStart = overlay.indexOf('addTtsStateChangedListener((event) => {');
    const stateEnd = overlay.indexOf('addTtsProgressListener(', stateStart);
    const stateBlock = overlay.slice(stateStart, stateEnd);
    const switchClearIndex = stateBlock.indexOf('ttsSwitchingFromSessionRef.current = null;');
    expect(switchClearIndex).toBeGreaterThan(-1);
    const confirmedIndex = stateBlock.indexOf(
      "const confirmedStartState = event.state === 'playing' || event.state === 'paused';",
    );
    expect(confirmedIndex).toBeGreaterThan(switchClearIndex);
    expect(stateBlock).toContain('confirmedStartState &&');
    expect(stateBlock).toContain('ttsPendingAttachChapterRef.current = null;');
    expect(stateBlock).toContain('ttsManualChapterDetachedRef.current = false;');
    expect(stateBlock).toContain('setTtsManualDetached(false);');
    expect(stateBlock).toContain('markTtsFollowAttached(session.bookId, event.playbackSessionId);');
    const detachIndex = stateBlock.indexOf(
      'ttsManualChapterDetachedRef.current = false;',
      confirmedIndex,
    );
    expect(detachIndex).toBeGreaterThan(confirmedIndex);
    // loading 准备态不得进入解除脱离分支。
    const detachGuard = stateBlock.slice(confirmedIndex, detachIndex);
    expect(detachGuard).toContain('confirmedStartState &&');
    expect(detachGuard).not.toContain('isActiveTtsState(event.state)');

    const startFn = arrowFunction('startTtsForCurrentChapter').getText(overlaySf);
    expect(startFn).not.toContain('void prevDetached;');
    expect(startFn).not.toContain('const prevDetached =');
    const okIndex = startFn.indexOf('if (!ok) {');
    const commitIndex = startFn.indexOf(
      'if (pendingAttach && startOpSeq === ttsStartOpSeqRef.current) {',
      startFn.indexOf('return false;', okIndex),
    );
    expect(commitIndex).toBeGreaterThan(-1);
    const commitBlock = startFn.slice(commitIndex);
    expect(commitBlock).toContain('ttsPendingAttachChapterRef.current === chapter.chapterIndex &&');
    expect(commitBlock).toContain('chapterSlotRef.current === slot');
  });

  it('F-05：快照跳转有效分支在 queueProgressSave 之前同步重置像素偏移与到底标记', () => {
    const jump = arrowFunction('handleJumpToTtsPlayingChapter').getText(overlaySf);
    const saveIndex = jump.indexOf('void queueProgressSave();');
    expect(saveIndex).toBeGreaterThan(-1);
    const beforeSave = jump.slice(0, saveIndex);
    const slotIndex = beforeSave.indexOf('chapterSlotRef.current = restored.chapterSlot;');
    const paraIndex = beforeSave.indexOf('paragraphIndexRef.current = restored.paragraphIndex;');
    expect(slotIndex).toBeGreaterThan(-1);
    expect(paraIndex).toBeGreaterThan(slotIndex);
    const offsetIndex = beforeSave.lastIndexOf('offsetRef.current = 0;');
    const restoreTargetIndex = beforeSave.lastIndexOf('restoreTargetRef.current = 0;');
    const restoredIndex = beforeSave.lastIndexOf('restoredRef.current = true;');
    const reachedEndIndex = beforeSave.lastIndexOf('reachedEndRef.current = false;');
    expect(offsetIndex).toBeGreaterThan(paraIndex);
    expect(restoreTargetIndex).toBeGreaterThan(paraIndex);
    expect(restoredIndex).toBeGreaterThan(paraIndex);
    expect(reachedEndIndex).toBeGreaterThan(paraIndex);
    expect(offsetIndex).toBeLessThan(saveIndex);
    expect(reachedEndIndex).toBeLessThan(saveIndex);
    // else 分支不再重复写 restoreTargetRef / restoredRef。
    const elseIndex = jump.indexOf('} else {', beforeSave.indexOf('if (isPagedTurnMode(effectiveTurnMode)) {'));
    expect(elseIndex).toBeGreaterThan(-1);
    const elseBlock = jump.slice(elseIndex, saveIndex);
    expect(elseBlock).not.toContain('restoreTargetRef.current = 0;');
    expect(elseBlock).not.toContain('restoredRef.current = true;');
  });
});
