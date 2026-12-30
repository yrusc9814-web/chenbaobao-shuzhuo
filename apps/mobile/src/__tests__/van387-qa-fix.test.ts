/**
 * T-VAN-387-QA-FIX：模拟器实测暴露的 4 项交互 / 触控热区修复回归（源码静态断言）。
 *
 * 1. 详情页点「移除这本书…」展开确认卡后自动滚入视野；
 * 2. 「按本勾选」整行可点（≥52dp）+ 书房展开书单自动带入视野；
 * 3. 设置页字体 / 深浅色 Chip 与「+」抽屉功能 / 档位 Chip 补齐 48dp 真实可点热区；
 * 4. 「+」抽屉首屏（读书打卡态）补轻量找回直达入口。
 *
 * 沿用仓库既有方式：只读源码断言，不加载 React / RN。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

/** 取源码中从 startAnchor 开始到 endAnchor 的区间（断言调用顺序用）。 */
function sliceBetween(source: string, startAnchor: string, endAnchor: string): string {
  const start = source.indexOf(startAnchor);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('修复 1：详情页移除确认卡自动滚入视野', () => {
  const postures = readSource('../components/primitives/ScreenPostures.tsx');
  const detail = readSource('../components/BookDetailContent.tsx');

  it('TableScreen 向后兼容透传 scrollViewRef 与 onContentSizeChange', () => {
    expect(postures).toContain('readonly scrollViewRef?: RefObject<ScrollView | null>;');
    expect(postures).toContain(
      'readonly onContentSizeChange?: (width: number, height: number) => void;',
    );
    expect(postures).toContain('ref={scrollViewRef}');
    expect(postures).toContain('onContentSizeChange={onContentSizeChange}');
  });

  it('BookDetailContent 展开确认卡后一次性滚到底，减弱动态时不做动画', () => {
    expect(detail).toContain('const reduceMotion = useEffectiveReducedMotion();');
    expect(detail).toContain('const detailScrollRef = useRef<ScrollView | null>(null);');
    expect(detail).toContain('const pendingScrollToRemovalRef = useRef(false);');
    expect(detail).toContain('pendingScrollToRemovalRef.current = true;');
    expect(detail).toContain('scrollToEnd({ animated: !reduceMotion })');
    expect(detail).toContain('scrollViewRef={detailScrollRef}');
    expect(detail).toContain('onContentSizeChange={scrollToRemovalCard}');
    expect(detail).toContain('<View onLayout={scrollToRemovalCard}>');
    // 切书与收起确认卡时复位一次性滚动标记。
    expect(detail).toContain('pendingScrollToRemovalRef.current = false;');
  });

  it('BookDetailContent 仍只含 1 处 styles.removalSection / 1 个 KeyCapsule / 零嵌套 CheckRing', () => {
    expect(detail.match(/styles\.removalSection/g)?.length ?? 0).toBe(1);
    expect(detail.match(/<KeyCapsule\b/g)).toHaveLength(1);
    expect(detail.match(/<CheckRing[^>]*onPress=/g)).toBeNull();
  });
});

describe('修复 2：CheckSelectRow 整行可点 + 书房自动带入视野', () => {
  const rows = readSource('../components/primitives/Rows.tsx');
  const primitivesIndex = readSource('../components/primitives/index.ts');
  const card = readSource('../components/DismissedBuiltinBooksCard.tsx');
  const libraryTab = sliceBetween(
    readSource('../../app/index.tsx'),
    'function LibraryTab(',
    'function ProbeLinks(',
  );

  it('CheckSelectRow：外层单一 Pressable ≥52dp、checkbox 语义、CheckRing 纯展示且无障碍隔离', () => {
    const rowBlock = rows.slice(rows.indexOf('export function CheckSelectRow('));
    expect(rowBlock).toContain('minHeight: 52,');
    expect(rowBlock).toContain('accessibilityRole="checkbox"');
    expect(rowBlock).toContain('accessibilityState={{ checked, disabled }}');
    expect(rowBlock).toContain('<SerifText variant="name" numberOfLines={1}');
    expect(rowBlock).toContain('variant="caption"');
    expect(rowBlock).toContain('numberOfLines={1}');
    expect(rowBlock).toContain(
      '<View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">',
    );
    expect(rowBlock).toContain('<CheckRing checked={checked} accessibilityLabel={label} />');
    expect(rowBlock).not.toMatch(/<CheckRing[^>]*onPress=/);
    expect((rowBlock.match(/<Pressable/g) ?? []).length).toBe(1);
  });

  it('primitives/index.ts 导出 CheckSelectRow 与 props 类型', () => {
    expect(primitivesIndex).toContain('CheckSelectRow');
    expect(primitivesIndex).toContain('CheckSelectRowProps');
  });

  it('DismissedBuiltinBooksCard 勾选行改用 CheckSelectRow，保持零直接 Pressable', () => {
    expect(card).toContain('<CheckSelectRow');
    expect(card).toContain('handleToggleItem(item.packId)');
    expect(card.match(/<Pressable/g)).toBeNull();
  });

  it('LibraryTab 展开勾选书单后经 onContentSizeChange 一次性滚到底部', () => {
    expect(libraryTab).toContain('const reduceMotion = useEffectiveReducedMotion();');
    expect(libraryTab).toContain('const libraryScrollRef = useRef<ScrollView | null>(null);');
    expect(libraryTab).toContain('const pendingScrollToDismissedRef = useRef(false);');
    expect(libraryTab).toContain('ref={libraryScrollRef}');
    expect(libraryTab).toContain('onContentSizeChange={handleLibraryContentSizeChange}');
    expect(libraryTab).toContain(
      'libraryScrollRef.current?.scrollToEnd({ animated: !reduceMotion })',
    );
    expect(libraryTab).toContain('onExpandChange={handleDismissedExpandChange}');
    expect(libraryTab).toContain('pendingScrollToDismissedRef.current = expanded;');
  });
});

describe('修复 3：Chip 48dp 真实热区（explicitTouchTarget）', () => {
  const controls = readSource('../components/primitives/Controls.tsx');
  const settings = readSource('../settings/SettingsOverlay.tsx');
  const sheet = readSource('../components/motion/MultiDetentSpringSheet.tsx');

  it('Chip 新增向后兼容 explicitTouchTarget：外层 48dp 容器 + 内层 32dp 胶囊，默认分支 hitSlop 不变', () => {
    expect(controls).toContain('readonly explicitTouchTarget?: boolean;');
    expect(controls).toContain('explicitTouchTarget = false,');
    const explicitBlock = sliceBetween(
      controls,
      'if (explicitTouchTarget) {',
      '\n  }\n  return (',
    );
    expect(explicitBlock).toContain('minHeight: layout.minTouchTarget,');
    expect(explicitBlock).toContain('minWidth: layout.minTouchTarget,');
    expect(explicitBlock).toContain("justifyContent: 'center',");
    expect(explicitBlock).toContain('height: layout.smallCapsuleHeight,');
    expect(explicitBlock).toContain('borderRadius: radii.full,');
    expect(explicitBlock).toContain('paddingHorizontal: 14,');
    expect(explicitBlock).not.toContain('hitSlop');
    // 默认调用方（未传 explicitTouchTarget）仍走原 hitSlop 分支。
    expect(controls).toContain('hitSlop={HIT_SLOP_8}');
  });

  it('SettingsOverlay 外观 3 枚深浅色 Chip 与 4 枚阅读字体 Chip 传 explicitTouchTarget 并收紧纵向间距', () => {
    const appearanceSection = sliceBetween(
      settings,
      '{/* 1. 外观与深浅色 */}',
      '{/* 2. AI 伴读与简评 */}',
    );
    expect(appearanceSection).toContain('APP_THEME_MODE_OPTIONS.map');
    expect(appearanceSection).toContain('READER_FONT_OPTIONS.map');
    expect((appearanceSection.match(/explicitTouchTarget/g) ?? []).length).toBe(2);
    expect((appearanceSection.match(/styles\.touchChipRow/g) ?? []).length).toBe(2);
    expect(settings).toContain('touchChipRow: {');
    expect(sliceBetween(settings, 'touchChipRow: {', '},')).toContain('rowGap: 0,');
  });

  it('MultiDetentSpringSheet 顶部功能 3 枚 Chip 与 3 枚档位 Chip 全部传 explicitTouchTarget', () => {
    // 源码层 4 处：功能切换 3 枚 + DETENT_CHIPS.map 内 1 枚（运行时渲染 3 枚档位 Chip）。
    expect((sheet.match(/explicitTouchTarget/g) ?? []).length).toBe(4);
    const modeRow = sliceBetween(sheet, '{/* 功能切换行', '{/* 更多选项展开后');
    expect(modeRow).toContain('marginTop: 2');
    expect((modeRow.match(/explicitTouchTarget/g) ?? []).length).toBe(3);
    const detentRow = sliceBetween(
      sheet,
      '{detentOptionsOpen && !pasteCompact ? (',
      'DETENT_CHIPS.map',
    );
    expect(detentRow).toContain('marginTop: 0,');
    const detentChips = sliceBetween(
      sheet,
      'DETENT_CHIPS.map((label, i) => (',
      'onPress={() => sheetRef.current?.snapToIndex(i)}',
    );
    expect(detentChips).toContain('explicitTouchTarget');
  });
});

describe('修复 4：「+」抽屉首屏（读书打卡态）补轻量找回直达入口', () => {
  const sheet = readSource('../components/motion/MultiDetentSpringSheet.tsx');
  const checkinBlock = sliceBetween(sheet, '{isCheckin ? (', ') : pasteOpen ? (');

  it('有已收起内置书时在保存打卡下方渲染 48dp 直达提示，点击切换导入模式', () => {
    expect(checkinBlock).toContain('isCheckin && (dismissedBuiltinPackCount ?? 0) > 0');
    expect(checkinBlock).toContain('本已收起的内置书可离线找回');
    expect(checkinBlock).toContain('去找回');
    expect(checkinBlock).toContain("switchMode('import')");
    expect(checkinBlock.indexOf('保存打卡')).toBeLessThan(
      checkinBlock.indexOf('本已收起的内置书可离线找回'),
    );
    // 零嵌套 Pressable：提示条内只有文字，没有第二个 Pressable。
    expect((checkinBlock.match(/<Pressable/g) ?? []).length).toBe(1);
  });

  it('提示条 ≥48dp、零阴影零渐变，暖米水洼底 + hairline 边框，右侧标签色提示', () => {
    expect(sheet).toContain('checkinDismissedEntry: {');
    const entryStyle = sliceBetween(
      sheet,
      'checkinDismissedEntry: {',
      'checkinDismissedEntryPressed: {',
    );
    expect(entryStyle).toContain('minHeight: 48,');
    expect(entryStyle).toContain('backgroundColor: colors.wash,');
    expect(entryStyle).toContain('borderColor: colors.hairline,');
    expect(sheet).not.toContain('shadowColor');
    expect(sheet).not.toContain('LinearGradient');
    expect(sheet).toContain('checkinDismissedAction: {');
    expect(sliceBetween(sheet, 'checkinDismissedAction: {', '},')).toContain('color: colors.link,');
  });
});
