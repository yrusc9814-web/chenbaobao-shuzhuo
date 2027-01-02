/**
 * VAN-326 设置页手风琴：四行默认收起、单展开与动态外观迁移。
 *
 * 纯函数直接导入断言；组件接线只读源码，不加载 React / RN。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  APP_THEME_MODE_OPTIONS,
  SETTINGS_ACCORDION_SECTIONS,
  SETTINGS_SECTION_COUNT,
  describeAiSectionSummary,
  describeAppearanceSectionSummary,
  describeClubSectionSummary,
  describeReminderSectionSummary,
  formatSettingsSectionCount,
  resolveInitialExpandedSection,
} from '../view-model';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('SETTINGS_ACCORDION_SECTIONS / formatSettingsSectionCount', () => {
  it('四项手风琴顺序稳定且计数动态输出「共 4 项」', () => {
    expect(SETTINGS_ACCORDION_SECTIONS).toEqual(['appearance', 'ai', 'reminder', 'club']);
    expect(SETTINGS_ACCORDION_SECTIONS).toHaveLength(4);
    expect(SETTINGS_SECTION_COUNT).toBe(4);
    expect(formatSettingsSectionCount()).toBe('共 4 项');
    expect(formatSettingsSectionCount(3)).toBe('共 3 项');
    expect(formatSettingsSectionCount(-1)).toBe('共 0 项');
    expect(formatSettingsSectionCount(Number.NaN)).toBe('共 0 项');
  });
});

describe('APP_THEME_MODE_OPTIONS / describeAppearanceSectionSummary', () => {
  it('三档选项顺序为浅色 / 深色 / 跟随系统', () => {
    expect(APP_THEME_MODE_OPTIONS).toEqual([
      { value: 'light', label: '浅色' },
      { value: 'dark', label: '深色' },
      { value: 'system', label: '跟随系统' },
    ]);
  });

  it('合法模式返回对应中文标签，非法脏值安全回退为「浅色」', () => {
    expect(describeAppearanceSectionSummary('light')).toBe('浅色');
    expect(describeAppearanceSectionSummary('dark')).toBe('深色');
    expect(describeAppearanceSectionSummary('system')).toBe('跟随系统');
    expect(describeAppearanceSectionSummary('')).toBe('浅色');
    expect(describeAppearanceSectionSummary('sepia')).toBe('浅色');
    expect(describeAppearanceSectionSummary(null as unknown as string)).toBe('浅色');
    expect(describeAppearanceSectionSummary(undefined as unknown as string)).toBe('浅色');
  });
});

describe('describeAiSectionSummary', () => {
  it('已配置时带厂商中文名（OpenAI 兼容 / Google Gemini / Anthropic）', () => {
    expect(
      describeAiSectionSummary({ hasApiKey: true, provider: 'openai_compatible' }),
    ).toBe('已配置 · OpenAI 兼容');
    expect(describeAiSectionSummary({ hasApiKey: true, provider: 'gemini' })).toBe(
      '已配置 · Google Gemini',
    );
    expect(describeAiSectionSummary({ hasApiKey: true, provider: 'anthropic' })).toBe(
      '已配置 · Anthropic',
    );
  });

  it('未知厂商回落 OpenAI 兼容；未配置只给「未配置」', () => {
    expect(describeAiSectionSummary({ hasApiKey: true, provider: 'unknown' })).toBe(
      '已配置 · OpenAI 兼容',
    );
    expect(describeAiSectionSummary({ hasApiKey: false, provider: 'gemini' })).toBe(
      '未配置',
    );
  });
});

describe('describeReminderSectionSummary', () => {
  it('开启时给出「每天 HH:MM」，两位补零', () => {
    expect(describeReminderSectionSummary({ enabled: true, hour: 8, minute: 0 })).toBe(
      '每天 08:00',
    );
    expect(describeReminderSectionSummary({ enabled: true, hour: 20, minute: 30 })).toBe(
      '每天 20:30',
    );
    expect(describeReminderSectionSummary({ enabled: true, hour: 22, minute: 5 })).toBe(
      '每天 22:05',
    );
  });

  it('开启但时间非法时整体回落 20:30；关闭时只给「未开启」', () => {
    expect(describeReminderSectionSummary({ enabled: true, hour: 25, minute: 61 })).toBe(
      '每天 20:30',
    );
    expect(
      describeReminderSectionSummary({ enabled: true, hour: Number.NaN, minute: 30 }),
    ).toBe('每天 20:30');
    expect(describeReminderSectionSummary({ enabled: false, hour: 8, minute: 0 })).toBe(
      '未开启',
    );
  });
});

describe('describeClubSectionSummary', () => {
  it('已绑定优先取 displayName', () => {
    expect(
      describeClubSectionSummary({
        bound: true,
        member: { displayName: '阿禾', clubName: '南山书院' },
        pendingOutboxCount: 2,
      }),
    ).toBe('已绑定 · 阿禾');
  });

  it('displayName 为空白时取 clubName；均为空白兜底「我的书院」', () => {
    expect(
      describeClubSectionSummary({
        bound: true,
        member: { displayName: '   ', clubName: '南山书院' },
        pendingOutboxCount: 0,
      }),
    ).toBe('已绑定 · 南山书院');
    expect(
      describeClubSectionSummary({
        bound: true,
        member: { displayName: '', clubName: null },
        pendingOutboxCount: 0,
      }),
    ).toBe('已绑定 · 我的书院');
    expect(
      describeClubSectionSummary({
        bound: true,
        member: { displayName: '', clubName: '  ' },
        pendingOutboxCount: 0,
      }),
    ).toBe('已绑定 · 我的书院');
  });

  it('未绑定且有正整数待同步时给出条数；0 / 负数 / 非法值只给「未绑定」', () => {
    expect(
      describeClubSectionSummary({
        bound: false,
        member: null,
        pendingOutboxCount: 3,
      }),
    ).toBe('未绑定 · 3 条待同步');
    expect(
      describeClubSectionSummary({
        bound: false,
        member: null,
        pendingOutboxCount: 0,
      }),
    ).toBe('未绑定');
    expect(
      describeClubSectionSummary({
        bound: false,
        member: null,
        pendingOutboxCount: -5,
      }),
    ).toBe('未绑定');
    expect(
      describeClubSectionSummary({
        bound: false,
        member: null,
        pendingOutboxCount: Number.NaN,
      }),
    ).toBe('未绑定');
    expect(
      describeClubSectionSummary({
        bound: false,
        member: null,
        pendingOutboxCount: Number.POSITIVE_INFINITY,
      }),
    ).toBe('未绑定');
  });

  it('bound 为 true 但 member 为 null 视作未绑定口径', () => {
    expect(
      describeClubSectionSummary({
        bound: true,
        member: null,
        pendingOutboxCount: 0,
      }),
    ).toBe('未绑定');
  });
});

describe('resolveInitialExpandedSection', () => {
  it("'club' 展开书院区，'ai' 展开 AI 区，其余全部收起", () => {
    expect(resolveInitialExpandedSection('club')).toBe('club');
    expect(resolveInitialExpandedSection('ai')).toBe('ai');
    expect(resolveInitialExpandedSection(null)).toBeNull();
    expect(resolveInitialExpandedSection(undefined)).toBeNull();
    expect(resolveInitialExpandedSection('appearance' as never)).toBeNull();
    expect(resolveInitialExpandedSection('reminder' as never)).toBeNull();
    expect(resolveInitialExpandedSection('' as never)).toBeNull();
    expect(resolveInitialExpandedSection(42 as never)).toBeNull();
  });
});

describe('SettingsOverlay 手风琴接线（源码断言）', () => {
  const source = readSource('../SettingsOverlay.tsx');

  it('默认四行收起：expandedSection 由 resolveInitialExpandedSection 初始化，单展开互斥', () => {
    expect(source).toContain(
      'const [expandedSection, setExpandedSection] = useState<SettingsAccordionSection | null>(() =>\n    resolveInitialExpandedSection(initialSection),\n  );',
    );
    expect(source).toContain(
      'setExpandedSection((previous) => (previous === section ? null : section));',
    );
    expect(source).toContain(
      'const initial = resolveInitialExpandedSection(initialSection);',
    );
    expect(source).toContain('if (initial !== null) {\n      setExpandedSection(initial);\n    }');
  });

  it('顶栏计数走 formatSettingsSectionCount，不再硬编码「共 3 项」', () => {
    expect(source).toContain('{formatSettingsSectionCount()}');
    expect(source).not.toContain('共 3 项');
  });

  it('全量动态主题迁移：useTheme + createStyles(colors) + Switch 语义色', () => {
    expect(source).toContain('const { colors, themeMode, setThemeMode } = useTheme();');
    expect(source).toContain('const styles = useMemo(() => getThemedStyles(colors), [colors]);');
    expect(source).toContain('function createStyles(colors: ThemeColors)');
    expect(source).toContain('const themedStylesCache = new WeakMap<ThemeColors, ReturnType<typeof createStyles>>();');
    expect(source).not.toContain('const styles = StyleSheet.create(');
    expect(source).toContain('trackColor={{ false: colors.switchTrackOff, true: colors.switchTrackOn }}');
    expect(source).toContain('thumbColor={colors.switchThumb}');
  });

  it('外观与深浅色区块接线：三档纸面 Chip 点选即切', () => {
    const appearanceSection = source.slice(
      source.indexOf('{/* 1. 外观与深浅色 */}'),
      source.indexOf('{/* 2. AI 伴读与简评 */}'),
    );
    expect(appearanceSection).toContain('title="外观与深浅色"');
    expect(appearanceSection).toContain('describeAppearanceSectionSummary(themeMode)');
    expect(appearanceSection).toContain('在纸面日间阅读与深松夜墨界面间切换。');
    expect(appearanceSection).toContain('APP_THEME_MODE_OPTIONS.map');
    expect(appearanceSection).toContain('surface="paper"');
    expect(appearanceSection).toContain('selected={themeMode === option.value}');
    expect(appearanceSection).toContain('setThemeMode(option.value, {');
    expect(appearanceSection).toContain('origin: extractTouchOrigin(event),');
    expect(appearanceSection).toContain('reducedMotion: reduceMotion,');
  });

  it('Chevron 图标与减弱动态真正接入展开过渡', () => {
    expect(source).toContain("import { ArrowLeft, ChevronDown, ChevronRight } from 'lucide-react-native';");
    expect(source).toContain("import { useEffectiveReducedMotion } from '../components/motion';");
    expect(source).toContain('const reduceMotion = useEffectiveReducedMotion();');
    expect(source).toContain('reducedMotion={reduceMotion}');
    expect(source.match(/<ChevronDown size=\{16\} color=\{colors\.ink3\}/g)?.length ?? 0).toBe(4);
    expect(source.match(/<ChevronRight size=\{16\} color=\{colors\.ink3\}/g)?.length ?? 0).toBe(4);
  });

  it('Switch 不嵌套在 Pressable 内（兄弟结构）', () => {
    const reminderSection = source.slice(
      source.indexOf('{/* 3. 每日学习提醒 */}'),
      source.indexOf('{/* 4. 书院与同步 */}'),
    );
    const wrapIdx = reminderSection.indexOf('<View style={styles.reminderSwitchWrap}>');
    expect(wrapIdx).toBeGreaterThan(-1);
    const beforeWrap = reminderSection.slice(Math.max(0, wrapIdx - 60), wrapIdx);
    expect(beforeWrap).toContain('</Pressable>');
    expect(beforeWrap).not.toMatch(/<Pressable[^>]*>\s*$/);
  });

  it('行头可点、带 expanded 无障碍状态与 48dp 热区', () => {
    expect((source.match(/accessibilityState=\{\{ expanded: appearanceExpanded \}\}/g) ?? []).length).toBe(1);
    expect((source.match(/accessibilityState=\{\{ expanded: aiExpanded \}\}/g) ?? []).length).toBe(1);
    expect((source.match(/accessibilityState=\{\{ expanded: reminderExpanded \}\}/g) ?? []).length).toBe(2);
    expect((source.match(/accessibilityState=\{\{ expanded: clubExpanded \}\}/g) ?? []).length).toBe(1);
    expect(source).toContain('style={styles.sectionHeader}');
    expect(source).toContain(
      'sectionHeader: {\n    minHeight: 48,\n    flexDirection: \'row\',\n    alignItems: \'center\',\n    columnGap: 10,\n    paddingVertical: 4,\n  },',
    );
    expect(source).toContain('chevronKey: {\n    minWidth: 48,\n    minHeight: 48,');
  });

  it('书院 / AI 区块外层锚点与初始滚动定位 effect 原文保留', () => {
    expect(source).toContain('<View collapsable={false} onLayout={handleClubSectionLayout}>');
    expect(source).toContain('<View collapsable={false} onLayout={handleAiSectionLayout}>');
    expect(source).toContain(
      'const targetY = resolveInitialSectionScrollY(initialSection, clubSectionY, aiSectionY);',
    );
    expect(source).toContain(
      '}, [aiHydrated, aiSectionY, clubSectionY, driverReady, initialSection, scrollRef]);',
    );
  });

  it('展开体淡入容器尊重减弱动态，零阴影零渐变', () => {
    expect(source).toContain('function AccordionReveal(');
    expect(source).toContain('useNativeDriver: true,');
    expect(source).not.toContain('elevation');
    expect(source).not.toContain('shadow');
    expect(source).not.toContain('expo-blur');
    expect(source).not.toContain('expo-linear-gradient');
  });

  it('AC1 提醒行左侧 Pressable 可收缩，Switch 与箭头为兄弟，四行箭头槽右对齐', () => {
    expect(source).toContain('style={[styles.sectionHeader, styles.reminderHeaderPress]}');
    expect(source).toContain('reminderHeaderPress: {\n    flex: 1,\n    minWidth: 0,\n  },');
    expect(source).toContain(
      "reminderRow: {\n    flexDirection: 'row',\n    alignItems: 'center',\n    columnGap: 8,\n    marginTop: 4,\n  },",
    );
    // 第 1 / 2 / 4 行用 48dp 居中槽；第 3 行 chevronKey 同样 48dp 居中，四行箭头右缘一致。
    expect(
      (source.match(/style=\{styles\.headerChevronSlot\}/g) ?? []).length,
    ).toBe(3);
    expect(source).toContain(
      "headerChevronSlot: {\n    width: 48,\n    height: 48,\n    alignItems: 'center',\n    justifyContent: 'center',\n  },",
    );
    expect(source).toContain(
      "chevronKey: {\n    minWidth: 48,\n    minHeight: 48,\n    alignItems: 'center',\n    justifyContent: 'center',\n  },",
    );
    expect(source).toContain('hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}');
  });

  it('AC2 通知权限被拒引导块移出提醒折叠体，收起态拨 Switch 也能立即看到', () => {
    const reminderSection = source.slice(
      source.indexOf('{/* 3. 每日学习提醒 */}'),
      source.indexOf('{/* 4. 书院与同步 */}'),
    );
    const foldStart = reminderSection.indexOf('{reminderExpanded ? (');
    const foldEnd = reminderSection.indexOf(') : null}', foldStart);
    const permissionIdx = reminderSection.indexOf('{permissionDenied ? (');
    const dividerIdx = reminderSection.indexOf('<Hairline style={styles.sectionDivider} />');
    expect(foldStart).toBeGreaterThan(-1);
    expect(foldEnd).toBeGreaterThan(foldStart);
    expect(permissionIdx).toBeGreaterThan(foldEnd);
    expect(dividerIdx).toBeGreaterThan(permissionIdx);
    expect(reminderSection.slice(foldStart, foldEnd)).not.toContain('permissionDenied');
    const permissionBlock = reminderSection.slice(permissionIdx, dividerIdx);
    expect(permissionBlock).toContain('permissionGuidanceCopy()');
    expect(permissionBlock).toContain('label="打开系统通知设置"');
    expect(permissionBlock).toContain('style={[styles.permissionKey, styles.wellCapsule]}');
  });

  it('AC3 第 1 / 2 / 4 行标题区可收缩，右侧摘要单行省略并限宽防挤压', () => {
    expect(source).toContain('sectionHeadText: {\n    flex: 1,\n    minWidth: 0,\n  },');
    expect(source).toContain(
      "sectionSummaryTrailing: {\n    flexShrink: 1,\n    maxWidth: '46%',\n    color: colors.ink3,\n  },",
    );
    const appearanceSection = source.slice(
      source.indexOf('{/* 1. 外观与深浅色 */}'),
      source.indexOf('{/* 2. AI 伴读与简评 */}'),
    );
    const aiSection = source.slice(
      source.indexOf('{/* 2. AI 伴读与简评 */}'),
      source.indexOf('{/* 3. 每日学习提醒 */}'),
    );
    const clubSection = source.slice(source.indexOf('{/* 4. 书院与同步 */}'));
    for (const section of [appearanceSection, aiSection, clubSection]) {
      expect(section).toContain('numberOfLines={1}');
      expect(section).toContain('ellipsizeMode="tail"');
      expect(section).toContain('style={styles.sectionSummaryTrailing}');
    }
    expect(
      (source.match(/style=\{styles\.sectionSummaryTrailing\}/g) ?? []).length,
    ).toBe(3);
    // 提醒行左侧副摘要仍沿用无 maxWidth 的 sectionSummary。
    expect(source).toContain('style={styles.sectionSummary}');
  });
});
