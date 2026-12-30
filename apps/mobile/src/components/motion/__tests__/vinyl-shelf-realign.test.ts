/**
 * 书架重新对齐判断单测（T-VAN-387-B1 P0-4）。
 *
 * 覆盖：
 * 1. `shouldRealignVinylShelf` 纯函数各分支；
 * 2. `Vinyl3dPerspectiveShelf` 源码静态断言（拖拽标记与索引镜像已接入）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  shouldRealignAfterPanFinalize,
  shouldRealignVinylShelf,
} from '../vinyl-shelf-realign';

describe('shouldRealignVinylShelf', () => {
  it('尾部追加：焦点书位置未变，不回弹', () => {
    expect(
      shouldRealignVinylShelf({ foundIndex: 2, clamped: 2, windowCenterIndex: 2 }),
    ).toBe(false);
  });

  it('初始第 0 册追加：位置未变，不回弹', () => {
    expect(shouldRealignVinylShelf({ foundIndex: 0, clamped: 0, windowCenterIndex: 0 })).toBe(
      false,
    );
  });

  it('前插导致位置后移：需要回弹', () => {
    expect(
      shouldRealignVinylShelf({ foundIndex: 3, clamped: 3, windowCenterIndex: 2 }),
    ).toBe(true);
  });

  it('焦点书被删除：即使夹到 0 也回弹', () => {
    expect(
      shouldRealignVinylShelf({ foundIndex: -1, clamped: 0, windowCenterIndex: 2 }),
    ).toBe(true);
    expect(
      shouldRealignVinylShelf({ foundIndex: -1, clamped: 0, windowCenterIndex: 0 }),
    ).toBe(true);
  });

  it('普通稳定情形：不回弹', () => {
    expect(shouldRealignVinylShelf({ foundIndex: 1, clamped: 1, windowCenterIndex: 1 })).toBe(
      false,
    );
  });
});

describe('shouldRealignAfterPanFinalize（N01 / FIX2）', () => {
  it('未激活横滑（onStart 未触发）不补对齐', () => {
    expect(
      shouldRealignAfterPanFinalize({
        wasDragging: false,
        didEnd: false,
        endTarget: -1,
        maxIndex: 8,
      }),
    ).toBe(false);
    expect(
      shouldRealignAfterPanFinalize({
        wasDragging: false,
        didEnd: true,
        endTarget: 9,
        maxIndex: 8,
      }),
    ).toBe(false);
  });

  it('正常惯性滑行（含后台尾部追加后）不覆写 onEnd 弹簧', () => {
    expect(
      shouldRealignAfterPanFinalize({
        wasDragging: true,
        didEnd: true,
        endTarget: 3,
        maxIndex: 8,
      }),
    ).toBe(false);
    expect(
      shouldRealignAfterPanFinalize({
        wasDragging: true,
        didEnd: true,
        endTarget: 0,
        maxIndex: 8,
      }),
    ).toBe(false);
    expect(
      shouldRealignAfterPanFinalize({
        wasDragging: true,
        didEnd: true,
        endTarget: 8,
        maxIndex: 8,
      }),
    ).toBe(false);
  });

  it('手势被取消（未走 onEnd）必须补一次安全钳制对齐', () => {
    expect(
      shouldRealignAfterPanFinalize({
        wasDragging: true,
        didEnd: false,
        endTarget: -1,
        maxIndex: 8,
      }),
    ).toBe(true);
  });

  it('onEnd 目标因列表缩容越界时才补对齐', () => {
    expect(
      shouldRealignAfterPanFinalize({
        wasDragging: true,
        didEnd: true,
        endTarget: 5,
        maxIndex: 2,
      }),
    ).toBe(true);
    expect(
      shouldRealignAfterPanFinalize({
        wasDragging: true,
        didEnd: true,
        endTarget: -1,
        maxIndex: 2,
      }),
    ).toBe(true);
  });
});

describe('Vinyl3dPerspectiveShelf 源码静态断言', () => {
  const source = readFileSync(
    resolve(__dirname, '..', 'Vinyl3dPerspectiveShelf.tsx'),
    'utf8',
  );

  it('包含索引镜像与拖拽标记的关键语句', () => {
    expect(source).toContain('const maxIndexShared = useSharedValue(maxIndex);');
    expect(source).toContain('maxIndexShared.value = maxIndex');
    expect(source).toContain('const isDraggingShared = useSharedValue(false);');
    expect(source).toContain('isDraggingShared.value = true;');
    expect(source).toContain('isDraggingShared.value = false;');
    expect(source).toContain('isDraggingShared.value && foundIndex >= 0');
    expect(source).toContain('shouldRealignVinylShelf({ foundIndex, clamped, windowCenterIndex })');
  });

  it('N01 / FIX2：仅在 onStart 标记拖拽，onFinalize 传 endTarget 并只在取消或越界时补对齐', () => {
    const panStart = source.indexOf('const panGesture = useMemo(');
    const panEnd = source.indexOf('const focusedIndex');
    const panBlock = source.slice(panStart, panEnd);
    const onBeginStart = panBlock.indexOf('.onBegin(');
    const onStartStart = panBlock.indexOf('.onStart(');
    const onUpdateStart = panBlock.indexOf('.onUpdate(');
    const onEndStart = panBlock.indexOf('.onEnd(');
    const onFinalizeStart = panBlock.indexOf('.onFinalize(');
    expect(onBeginStart).toBeGreaterThan(-1);
    expect(onStartStart).toBeGreaterThan(onBeginStart);
    expect(onUpdateStart).toBeGreaterThan(onStartStart);
    expect(onEndStart).toBeGreaterThan(onUpdateStart);
    expect(onFinalizeStart).toBeGreaterThan(onEndStart);
    const onBeginBlock = panBlock.slice(onBeginStart, onStartStart);
    const onStartBlock = panBlock.slice(onStartStart, onUpdateStart);
    const onEndBlock = panBlock.slice(onEndStart, onFinalizeStart);
    expect(onBeginBlock).not.toContain('isDraggingShared.value = true;');
    expect(onStartBlock).toContain('isDraggingShared.value = true;');
    expect(onStartBlock).toContain('lastEndTargetShared.value = -1;');
    expect(onEndBlock).toContain('lastEndTargetShared.value = target;');
    // N01-R2-01：onEnd(event, success) 在 success=false（取消 / 失败）时早退不提交惯性投射。
    expect(onEndBlock).toMatch(
      /\.onEnd\(\(event, success\) => \{\s*if \(!success\) \{\s*return;\s*\}\s*didEndShared\.value = true;/,
    );
    expect(source).toContain('const lastEndTargetShared = useSharedValue(-1);');
    expect(source).toContain('if (shouldRealignVinylShelf({ foundIndex, clamped, windowCenterIndex })) {');
    // 已清理无读取的死状态 pendingRealignRef。
    expect(source).not.toContain('pendingRealignRef');
    expect(source).toContain('runOnJS(invokePanFinalize)(');
    expect(source).toContain('lastEndTargetShared.value,');
    expect(source).toContain('shouldRealignAfterPanFinalize({');
    expect(source).toContain('endTarget,');
    expect(source).toContain('maxIndex,');
    expect(source).toContain('const didEndShared = useSharedValue(false);');
    // 不再把 pendingRealign 直接当作打断惯性滑行的条件。
    expect(source).not.toContain('pendingRealign: pendingRealignRef.current');
  });

  it('panGesture 段内只使用 maxIndexShared.value，不再依赖 maxIndex', () => {
    const start = source.indexOf('const panGesture = useMemo(');
    const end = source.indexOf('const focusedIndex');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const segment = source.slice(start, end);
    expect(segment).toContain('maxIndexShared.value');
    expect(segment).not.toContain('maxIndex,');
    // 「Math.min(maxIndex」后不得直接跟裸 maxIndex（maxIndexShared.value 属正常）。
    expect(/Math\.min\(maxIndex(?!Shared)/.test(segment)).toBe(false);
  });

  it('N10：「详情」按钮热区严格 >= 48×48dp（minWidth 48 + alignItems center + hitSlop >= 12）且无阴影 / 渐变', () => {
    const openIndex = source.indexOf('onPress={handleOpenBook}');
    expect(openIndex).toBeGreaterThan(-1);
    const detailPressable = source.slice(
      source.lastIndexOf('<Pressable', openIndex),
      source.indexOf('</Pressable>', openIndex),
    );
    expect(detailPressable).toContain('style={styles.detailPress}');
    expect(detailPressable).toMatch(
      /hitSlop=\{\{ top: 12, bottom: 12, left: 12, right: 12 \}\}/,
    );
    expect(detailPressable).toContain('accessibilityLabel="翻看这本书"');
    const styleStart = source.indexOf('detailPress: {');
    const styleEnd = source.indexOf('},', styleStart);
    expect(styleStart).toBeGreaterThan(-1);
    const detailStyle = source.slice(styleStart, styleEnd);
    expect(detailStyle).toContain('minWidth: 48,');
    expect(detailStyle).toContain('minHeight: 48,');
    expect(detailStyle).toContain("alignItems: 'center',");
    expect(detailStyle).toContain("justifyContent: 'center',");
    expect(source).not.toContain('shadowColor');
    expect(source).not.toContain('shadowOpacity');
    expect(source).not.toContain('LinearGradient');
  });

  it('N10-R2 控制行与元信息行提供真实 48dp 布局盒：minHeight 48、详情键无负 marginVertical、翻页键不用 compactLayout', () => {
    const controlsRowStart = source.indexOf('  controlsRow: {');
    expect(controlsRowStart).toBeGreaterThan(-1);
    const controlsMetaStart = source.indexOf('  controlsMeta: {', controlsRowStart);
    expect(controlsMetaStart).toBeGreaterThan(controlsRowStart);
    const controlsRowStyle = source.slice(controlsRowStart, controlsMetaStart);
    expect(controlsRowStyle).toContain('minHeight: 48,');
    expect(controlsRowStyle).toContain('marginTop: 0,');

    const detailCommentStart = source.indexOf('  /** N10', controlsMetaStart);
    expect(detailCommentStart).toBeGreaterThan(controlsMetaStart);
    const controlsMetaStyle = source.slice(controlsMetaStart, detailCommentStart);
    expect(controlsMetaStyle).toContain('minHeight: 48,');

    const detailStyleStart = source.indexOf('  detailPress: {');
    expect(detailStyleStart).toBeGreaterThan(detailCommentStart);
    const detailStyleEnd = source.indexOf('  },', detailStyleStart);
    expect(detailStyleEnd).toBeGreaterThan(detailStyleStart);
    const detailStyle = source.slice(detailStyleStart, detailStyleEnd);
    expect(detailStyle).toContain('minWidth: 48,');
    expect(detailStyle).toContain('minHeight: 48,');
    expect(detailStyle).not.toContain('marginVertical');

    const controlsBlockStart = source.indexOf('<View style={styles.controlsRow}>');
    expect(controlsBlockStart).toBeGreaterThan(-1);
    const controlsBlock = source.slice(
      controlsBlockStart,
      source.indexOf('const styles = StyleSheet.create', controlsBlockStart),
    );
    expect(controlsBlock.match(/<RoundKey/g) ?? []).toHaveLength(2);
    expect(controlsBlock).not.toContain('compactLayout');
  });
});
