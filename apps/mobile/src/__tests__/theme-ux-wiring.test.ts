/**
 * 全局深浅色快捷入口与原生揭幕接线回归（VAN-426）。
 *
 * 纯源码静态断言：不加载 React / RN，零慢 I/O。
 * 覆盖今日页快捷按钮、设置页三档 Chip、胶囊与圆形键触控/排字、标题块副标题布局、
 * 根布局与首页状态栏单一来源。
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

function sourceExists(relativePath: string): boolean {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return existsSync(filePath);
}

/** 取源码中从 startAnchor 到其后第一个 endAnchor 的区间，便于做块内断言。 */
function sliceBetween(source: string, startAnchor: string, endAnchor: string): string {
  const start = source.indexOf(startAnchor);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('今日页顶栏深浅色快捷按钮（方案 A）', () => {
  const source = readSource('../today/TodayTab.tsx');

  it('标题块副标题下置、右侧容器间距收窄为 4', () => {
    expect(source).toContain('subtitlePlacement="below"');
    expect(source).toContain(
      "flexDirection: 'row', alignItems: 'center', columnGap: 4",
    );
  });

  it('导入 Moon 与 Sun，并按当前明暗切换图标与无障碍标签', () => {
    expect(source).toContain("import { Moon, Settings, Sun } from 'lucide-react-native';");
    expect(source).toContain('icon={isDark ? Sun : Moon}');
    expect(source).toContain(
      "accessibilityLabel={isDark ? '切换到浅色模式' : '切换到深色模式'}",
    );
  });

  it('点击走 setThemeMode 并携带点击圆心与减弱动态标记', () => {
    expect(source).toContain("setThemeMode(isDark ? 'light' : 'dark', {");
    expect(source).toContain('origin: extractTouchOrigin(event),');
    expect(source).toContain('reducedMotion: reduceMotion,');
  });

  it('右侧顺序为「我的金句 KeyCapsule」→「深浅色 RoundKey」→「设置 RoundKey」', () => {
    const favorites = source.indexOf('accessibilityLabel="打开我的金句"');
    const themeToggle = source.indexOf('icon={isDark ? Sun : Moon}');
    const settings = source.indexOf('icon={Settings}');
    expect(favorites).toBeGreaterThan(-1);
    expect(themeToggle).toBeGreaterThan(favorites);
    expect(settings).toBeGreaterThan(themeToggle);
  });
});

describe('设置页外观三档 Chip 接线', () => {
  const source = readSource('../settings/SettingsOverlay.tsx');
  const appearanceBlock = sliceBetween(
    source,
    'setThemeMode(option.value, {',
    '});',
  );

  it('三档 Chip 共用 setThemeMode，带点击圆心与减弱动态标记', () => {
    expect(source).toContain('setThemeMode(option.value, {');
    expect(appearanceBlock).toContain('origin: extractTouchOrigin(event),');
    expect(appearanceBlock).toContain('reducedMotion: reduceMotion,');
  });
});

describe('胶囊与圆形键原语', () => {
  const source = readSource('../components/primitives/Controls.tsx');
  const keyCapsule = sliceBetween(source, 'export function KeyCapsule(', '/** QuietCapsule 的 props。 */');
  const quietCapsule = sliceBetween(source, 'export function QuietCapsule(', '/** TextLink 的 props。 */');
  const roundKeyProps = sliceBetween(source, 'export interface RoundKeyProps {', 'export function RoundKey(');
  const chipProps = sliceBetween(source, 'export interface ChipProps {', 'export function Chip(');

  it('KeyCapsule 与 QuietCapsule 的 big 分支含 paddingHorizontal: 20', () => {
    expect(keyCapsule).toContain('paddingHorizontal: 20');
    expect(quietCapsule).toContain('paddingHorizontal: 20');
  });

  it('胶囊内部 SansText 单行尾部省略并居中', () => {
    for (const block of [keyCapsule, quietCapsule]) {
      expect(block).toContain('numberOfLines={1}');
      expect(block).toContain('ellipsizeMode="tail"');
      expect(block).toContain("textAlign: 'center'");
    }
  });

  it('RoundKey 与 Chip 的 onPress 均带 GestureResponderEvent 参数类型', () => {
    expect(roundKeyProps).toContain('readonly onPress: (event: GestureResponderEvent) => void;');
    expect(chipProps).toContain('readonly onPress?: (event: GestureResponderEvent) => void;');
  });
});

describe('FeltTitleBlock 副标题下置布局', () => {
  const source = readSource('../components/primitives/Surfaces.tsx');

  it('支持 subtitlePlacement 的 inline / below 两档', () => {
    expect(source).toContain("readonly subtitlePlacement?: 'inline' | 'below';");
  });

  it('below 分支：标题单行不收缩，副标题在顶排下方留 6dp 间距', () => {
    const belowBlock = sliceBetween(source, '{subtitleBelow && subtitle !== undefined ? (', ') : null}');
    expect(source).toContain('numberOfLines={subtitleBelow ? 1 : 2}');
    expect(source).toContain('subtitleBelow ? { flexShrink: 0 } : { flex: 1 }');
    expect(belowBlock).toContain('marginTop: 6');
  });

  it('below 分支：顶排两端对齐，标题与右侧插槽间距 8dp', () => {
    expect(source).toContain("justifyContent: subtitleBelow ? 'space-between' : 'flex-start'");
    expect(source).toContain('columnGap: subtitleBelow ? 8 : 12');
  });
});

describe('状态栏单一来源', () => {
  it('_layout.tsx 不再渲染 StatusBar，且保留 4s / 6s 启动页兜底', () => {
    const source = readSource('../../app/_layout.tsx');
    expect(source).not.toContain('<StatusBar');
    expect(source).not.toMatch(/import\s*\{[^}]*StatusBar[^}]*\}\s*from\s*'expo-status-bar'/);
    expect(source).toContain('const SPLASH_FAILSAFE_MS = 4000;');
    expect(source).toContain('((fontsLoaded || fontError !== null) && themeHydrated) || failsafeElapsed');
    expect(source).toContain('const hardTimer = setTimeout(hideSplashOnce, 6000);');
  });

  it('index.tsx 恰好渲染一处 <StatusBar style={statusBarStyle} /> 并命令式重推', () => {
    const source = readSource('../../app/index.tsx');
    const statusBarTagCount = source.split('<StatusBar').length - 1;
    expect(statusBarTagCount).toBe(1);
    expect(source).toContain('<StatusBar style={statusBarStyle} />');
    expect(source).toContain('const statusBarStyle =');
    expect(source).toContain('setStatusBarStyle(statusBarStyle, true);');
    expect(source).toContain("AppState?.addEventListener?.('change', (nextState) => {");
    expect(source).toContain("if (nextState === 'active') {");
  });
});

describe('主题回归测试文件存在且覆盖关键路径', () => {
  it('hydration 测试与 transition 测试均存在', () => {
    expect(sourceExists('../theme/__tests__/theme-hydration.test.ts')).toBe(true);
    expect(sourceExists('../theme/__tests__/theme-transition.test.ts')).toBe(true);
  });

  it('transition 测试覆盖完整时序、降级、单飞锁与前台取消', () => {
    const source = readSource('../theme/__tests__/theme-transition.test.ts');
    expect(source).toContain('(a) 明暗翻转完整时序');
    expect(source).toContain('(b) 同明暗切换');
    expect(source).toContain('(c) reducedMotion: true');
    expect(source).toContain('(d) 快照返回 false');
    expect(source).toContain('(d) 快照抛出异常');
    expect(source).toContain('(e) 单飞锁');
    expect(source).toContain('(f) AppState');
    expect(source).toContain('extractTouchOrigin');
  });
});
