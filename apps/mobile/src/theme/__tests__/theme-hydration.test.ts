/**
 * 全局主题冷启 hydration 与防闪白回归测试（P2-B）。
 *
 * 覆盖：
 * - `ThemeProvider` 暴露 `hydrated: boolean` 与 `useThemeHydrated()`；
 * - 显式传 `initialMode` 时立即 `hydrated: true` 且不触发 DB 初始化；
 * - 未传 `initialMode` 时初始为 `false`，持久化读取成功（如 `'dark'`）后置为 `true` 并应用深色色板；
 * - DB 初始化返回 `{ ok: false }` 或抛出异常时仍必置 `hydrated: true` 且保持默认 `'light'`；
 * - 用户在读取完成前手动 `setThemeMode` 时保留用户选择并置 `hydrated: true`；
 * - 静态校验 `app/_layout.tsx` 等待 `themeHydrated` 并保留 4s / 6s 兜底，
 *   `app.config.ts` 的 `expo-splash-screen` 配置包含深色启动页底色 `#08241B`。
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockInitMobileLocalDatabase,
  mockGetMobileDatabase,
  mockGetAppThemeMode,
  mockSetAppThemeMode,
  harness,
} = vi.hoisted(() => ({
  mockInitMobileLocalDatabase: vi.fn(),
  mockGetMobileDatabase: vi.fn(() => null),
  mockGetAppThemeMode: vi.fn(),
  mockSetAppThemeMode: vi.fn(),
  harness: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as Array<{
      fn: () => void | (() => void);
      deps: unknown[] | undefined;
      cleanup?: () => void;
    }>,
    stateCursor: 0,
    refCursor: 0,
    effectCursor: 0,
    contextValue: undefined as unknown,
  },
}));

type HookEffect = () => void | (() => void);

function resetHarness(): void {
  harness.states = [];
  harness.refs = [];
  harness.effects = [];
  harness.stateCursor = 0;
  harness.refCursor = 0;
  harness.effectCursor = 0;
  harness.contextValue = undefined;
}

vi.mock('react', () => ({
  createContext: (defaultValue: unknown) => {
    const ctx = {
      defaultValue,
      Provider: ({ value, children }: { value: unknown; children: unknown }) => {
        harness.contextValue = value;
        return children;
      },
    };
    return ctx;
  },
  useContext: (ctx: { defaultValue: unknown }) =>
    harness.contextValue !== undefined ? harness.contextValue : ctx.defaultValue,
  useState: <T,>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const idx = harness.stateCursor++;
    if (!(idx in harness.states)) {
      harness.states[idx] =
        typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)): void => {
      const prev = harness.states[idx] as T;
      harness.states[idx] =
        typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
    };
    return [harness.states[idx] as T, setState];
  },
  useRef: <T,>(initial: T): { current: T } => {
    const idx = harness.refCursor++;
    if (!(idx in harness.refs)) {
      harness.refs[idx] = { current: initial };
    }
    return harness.refs[idx] as { current: T };
  },
  useMemo: <T,>(factory: () => T): T => factory(),
  useCallback: <T extends (...args: never[]) => unknown>(fn: T): T => fn,
  useEffect: (fn: HookEffect, deps?: unknown[]): void => {
    const idx = harness.effectCursor++;
    const existing = harness.effects[idx];
    const changed =
      !existing ||
      !deps ||
      !existing.deps ||
      deps.length !== existing.deps.length ||
      deps.some((d, i) => !Object.is(d, existing.deps?.[i]));
    harness.effects[idx] = { fn, deps, cleanup: existing?.cleanup };
    if (changed) {
      if (existing?.cleanup) {
        existing.cleanup();
      }
      const cleanup = fn();
      harness.effects[idx] = {
        fn,
        deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      };
    }
  },
}));

vi.mock('react-native', () => ({
  useColorScheme: () => 'light',
}));

vi.mock('../../db/init', () => ({
  initMobileLocalDatabase: mockInitMobileLocalDatabase,
  getMobileDatabase: mockGetMobileDatabase,
}));

vi.mock('../../db/app-meta', async () => {
  const actual = await vi.importActual<typeof import('../../db/app-meta')>('../../db/app-meta');
  return {
    ...actual,
    getAppThemeMode: mockGetAppThemeMode,
    setAppThemeMode: mockSetAppThemeMode,
  };
});

import {
  ThemeProvider,
  useTheme,
  useThemeHydrated,
  type ThemeContextValue,
  type ThemeProviderProps,
} from '../ThemeContext';
import { darkColors, lightColors } from '../tokens';

function renderProvider(props: Omit<ThemeProviderProps, 'children'>): ThemeContextValue {
  harness.stateCursor = 0;
  harness.refCursor = 0;
  harness.effectCursor = 0;
  const element = ThemeProvider({ ...props, children: null }) as unknown as {
    props: { value: ThemeContextValue };
  };
  harness.contextValue = element.props.value;
  return element.props.value;
}

async function flushAsync(): Promise<void> {
  // 动态 `await import('../db/init')` 在 Vitest 下需要真实宏任务 tick 才能完成模块解析。
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('ThemeProvider hydration 状态与冷启防闪白', () => {
  beforeEach(() => {
    resetHarness();
    vi.clearAllMocks();
  });

  it('脱离 Provider 时 useTheme().hydrated 与 useThemeHydrated() 默认为 true', () => {
    expect(useTheme().hydrated).toBe(true);
    expect(useThemeHydrated()).toBe(true);
  });

  it('显式传 initialMode 时立即 hydrated: true 且不触发数据库读取', () => {
    const value = renderProvider({ initialMode: 'dark' });
    expect(value.hydrated).toBe(true);
    expect(value.themeMode).toBe('dark');
    expect(value.isDark).toBe(true);
    expect(value.colors).toBe(darkColors);
    expect(useThemeHydrated()).toBe(true);
    expect(mockInitMobileLocalDatabase).not.toHaveBeenCalled();
  });

  it('未传 initialMode 时初始 hydrated: false，读取 dark 后切深色并置 hydrated: true', async () => {
    mockInitMobileLocalDatabase.mockResolvedValue({ ok: true, driver: {} });
    mockGetAppThemeMode.mockResolvedValue('dark');

    const initial = renderProvider({});
    expect(initial.hydrated).toBe(false);
    expect(initial.themeMode).toBe('light');
    expect(useThemeHydrated()).toBe(false);

    await flushAsync();
    const after = renderProvider({});
    expect(after.hydrated).toBe(true);
    expect(after.themeMode).toBe('dark');
    expect(after.isDark).toBe(true);
    expect(after.colors.baize).toBe('#08241B');
    expect(useThemeHydrated()).toBe(true);
  });

  it('数据库 init 返回 ok: false 时仍必置 hydrated: true 并保留默认浅色', async () => {
    mockInitMobileLocalDatabase.mockResolvedValue({ ok: false, error: 'boom' });

    const initial = renderProvider({});
    expect(initial.hydrated).toBe(false);

    await flushAsync();
    const after = renderProvider({});
    expect(after.hydrated).toBe(true);
    expect(after.themeMode).toBe('light');
    expect(after.colors).toBe(lightColors);
    expect(mockGetAppThemeMode).not.toHaveBeenCalled();
  });

  it('持久化读取抛出异常时仍必置 hydrated: true 并保留默认浅色', async () => {
    mockInitMobileLocalDatabase.mockRejectedValue(new Error('sqlite unavailable'));

    const initial = renderProvider({});
    expect(initial.hydrated).toBe(false);

    await flushAsync();
    const after = renderProvider({});
    expect(after.hydrated).toBe(true);
    expect(after.themeMode).toBe('light');
    expect(after.colors).toBe(lightColors);
  });

  it('读取完成前用户手动切到 dark 时，用户选择不被晚到的 light 覆盖', async () => {
    let resolveMode: ((mode: 'light') => void) | null = null;
    mockInitMobileLocalDatabase.mockResolvedValue({ ok: true, driver: {} });
    mockGetAppThemeMode.mockImplementation(
      () =>
        new Promise<'light'>((resolve) => {
          resolveMode = resolve;
        }),
    );

    const initial = renderProvider({ persistMode: async () => undefined });
    expect(initial.hydrated).toBe(false);

    // 等待持久化读取进入 in-flight 状态，再触发用户手动切换。
    await vi.waitFor(() => {
      expect(resolveMode).not.toBeNull();
    });

    initial.setThemeMode('dark');
    const afterOverride = renderProvider({ persistMode: async () => undefined });
    expect(afterOverride.hydrated).toBe(true);
    expect(afterOverride.themeMode).toBe('dark');

    resolveMode!('light');
    await flushAsync();

    const afterLateRead = renderProvider({ persistMode: async () => undefined });
    expect(afterLateRead.hydrated).toBe(true);
    expect(afterLateRead.themeMode).toBe('dark');
    expect(afterLateRead.colors).toBe(darkColors);
  });
});

describe('_layout.tsx 与 app.config.ts 深色冷启配置守卫', () => {
  it('_layout.tsx 在 ThemeProvider 内等待 themeHydrated 并保留 4s 与 6s 兜底', () => {
    const layoutSource = readSource('../../../app/_layout.tsx');
    expect(layoutSource).toContain('const { colors, hydrated: themeHydrated } = useTheme();');
    expect(layoutSource).toContain(
      '((fontsLoaded || fontError !== null) && themeHydrated) || failsafeElapsed',
    );
    expect(layoutSource).toContain('const SPLASH_FAILSAFE_MS = 4000;');
    expect(layoutSource).toContain('const hardTimer = setTimeout(hideSplashOnce, 6000);');
    expect(layoutSource).toContain('<View style={rootStyle} />');
    expect(layoutSource).toContain('backgroundColor: colors.baize');
  });

  it('app.config.ts 的 expo-splash-screen 配置包含 dark 背景色 #08241B', () => {
    const configSource = readSource('../../../app.config.ts');
    expect(configSource).toContain("'expo-splash-screen'");
    expect(configSource).toContain("backgroundColor: '#F7F4EC'");
    expect(configSource).toContain("backgroundColor: '#08241B'");
    expect(configSource).toMatch(/dark:\s*\{[\s\S]*image:\s*'\.\/assets\/splash-icon\.png'[\s\S]*backgroundColor:\s*'#08241B'[\s\S]*\}/);
  });
});
