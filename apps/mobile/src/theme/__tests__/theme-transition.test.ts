/**
 * 全局主题切换编排单测（VAN-426 / VAN-441）。
 *
 * 覆盖：
 * - (a) 明暗翻转完整时序：抓快照 → 提交 → 双帧 → 揭幕（坐标、520ms 与方向参数）；
 * - (b) 同明暗切换（浅色系统下 light → system）同步提交，不触发原生揭幕；
 * - (c) 减弱动态跳过原生揭幕；
 * - (d) 快照返回 false 或抛异常时静默降级，状态与持久化照常生效且释放单飞锁；
 * - (e) 单飞锁防叠加与 980ms 兜底自动解锁；
 * - (f) AppState 离开前台取消揭幕并释放单飞锁；
 * - extractTouchOrigin 与 cancelThemeTransition 的边界行为；
 * - ThemeProvider 按明暗翻转方向透传 expand / shrink；
 * - Kotlin 原生源码静态契约：双向恒定羽化、禁 BlurMaskFilter、首帧防闪与 Promise 单次结算。
 */
import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const harness = {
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
    systemScheme: 'light' as 'light' | 'dark' | null,
    appStateHandlers: [] as Array<(nextState: string) => void>,
  };
  return {
    harness,
    capture: vi.fn(),
    start: vi.fn(),
    cancel: vi.fn(),
    available: vi.fn(),
    addEventListener: vi.fn(),
  };
});

type HookEffect = () => void | (() => void);

vi.mock('react', () => ({
  createContext: (defaultValue: unknown) => {
    const ctx = {
      defaultValue,
      Provider: ({ value, children }: { value: unknown; children: unknown }) => {
        mocks.harness.contextValue = value;
        return children;
      },
    };
    return ctx;
  },
  useContext: (ctx: { defaultValue: unknown }) =>
    mocks.harness.contextValue !== undefined ? mocks.harness.contextValue : ctx.defaultValue,
  useState: <T,>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
    const idx = mocks.harness.stateCursor++;
    if (!(idx in mocks.harness.states)) {
      mocks.harness.states[idx] =
        typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)): void => {
      const prev = mocks.harness.states[idx] as T;
      mocks.harness.states[idx] =
        typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
    };
    return [mocks.harness.states[idx] as T, setState];
  },
  useRef: <T,>(initial: T): { current: T } => {
    const idx = mocks.harness.refCursor++;
    if (!(idx in mocks.harness.refs)) {
      mocks.harness.refs[idx] = { current: initial };
    }
    return mocks.harness.refs[idx] as { current: T };
  },
  useMemo: <T,>(factory: () => T): T => factory(),
  useCallback: <T extends (...args: never[]) => unknown>(fn: T): T => fn,
  useEffect: (fn: HookEffect, deps?: unknown[]): void => {
    const idx = mocks.harness.effectCursor++;
    const existing = mocks.harness.effects[idx];
    const changed =
      !existing ||
      !deps ||
      !existing.deps ||
      deps.length !== existing.deps.length ||
      deps.some((d, i) => !Object.is(d, existing.deps?.[i]));
    mocks.harness.effects[idx] = { fn, deps, cleanup: existing?.cleanup };
    if (changed) {
      if (existing?.cleanup) {
        existing.cleanup();
      }
      const cleanup = fn();
      mocks.harness.effects[idx] = {
        fn,
        deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      };
    }
  },
}));

vi.mock('react-native', () => ({
  useColorScheme: () => mocks.harness.systemScheme,
  AppState: { addEventListener: mocks.addEventListener },
}));

vi.mock('../../../modules/glint-theme-reveal/src', () => ({
  isNativeThemeRevealAvailable: mocks.available,
  captureThemeRevealSnapshot: mocks.capture,
  startThemeReveal: mocks.start,
  cancelThemeReveal: mocks.cancel,
}));

import type { GestureResponderEvent } from 'react-native';

import { ThemeProvider, type ThemeContextValue, type ThemeProviderProps } from '../ThemeContext';
import {
  THEME_REVEAL_DURATION_MS,
  THEME_TRANSITION_LOCK_FALLBACK_MS,
  acquireThemeTransitionLock,
  cancelThemeTransition,
  extractTouchOrigin,
  isThemeTransitionLocked,
  releaseThemeTransitionLock,
  runThemeTransition,
} from '../theme-transition';

let rafQueue: Array<() => void> = [];

function installRafStub(): void {
  vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => {
    rafQueue.push(() => callback(0));
    return rafQueue.length;
  });
}

function resetHarness(): void {
  mocks.harness.states = [];
  mocks.harness.refs = [];
  mocks.harness.effects = [];
  mocks.harness.stateCursor = 0;
  mocks.harness.refCursor = 0;
  mocks.harness.effectCursor = 0;
  mocks.harness.contextValue = undefined;
  mocks.harness.systemScheme = 'light';
  mocks.harness.appStateHandlers = [];
}

function renderProvider(props: Omit<ThemeProviderProps, 'children'>): ThemeContextValue {
  mocks.harness.stateCursor = 0;
  mocks.harness.refCursor = 0;
  mocks.harness.effectCursor = 0;
  const element = ThemeProvider({ ...props, children: null }) as unknown as {
    props: { value: ThemeContextValue };
  };
  mocks.harness.contextValue = element.props.value;
  return element.props.value;
}

async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function flushFrame(): Promise<void> {
  const callbacks = rafQueue;
  rafQueue = [];
  for (const callback of callbacks) {
    callback();
  }
  await settle();
}

beforeEach(() => {
  resetHarness();
  vi.clearAllMocks();
  mocks.capture.mockResolvedValue(true);
  mocks.start.mockResolvedValue(true);
  mocks.cancel.mockImplementation(() => undefined);
  mocks.available.mockReturnValue(true);
  mocks.addEventListener.mockImplementation((...args: unknown[]) => {
    const handler = args[1] as (nextState: string) => void;
    mocks.harness.appStateHandlers.push(handler);
    return { remove: vi.fn() };
  });
});

afterEach(() => {
  releaseThemeTransitionLock();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rafQueue = [];
});

describe('runThemeTransition 时序与降级', () => {
  it('(a) 明暗翻转完整时序：快照 → 提交 → 双帧 → 揭幕，坐标与 520ms 准确', async () => {
    installRafStub();
    const events: string[] = [];
    mocks.capture.mockImplementation(async () => {
      events.push('capture');
      return true;
    });
    mocks.start.mockImplementation(async (...args: unknown[]) => {
      events.push(
        `start:${String(args[0])},${String(args[1])},${String(args[2])},${String(args[3])}`,
      );
      return true;
    });

    const pending = runThemeTransition({
      origin: { x: 120, y: 340 },
      commit: () => events.push('commit'),
    });

    await settle();
    expect(events).toEqual(['capture', 'commit']);
    expect(rafQueue).toHaveLength(1);

    await flushFrame();
    expect(events).toEqual(['capture', 'commit']);
    expect(rafQueue).toHaveLength(1);

    await flushFrame();
    await pending;

    expect(events).toEqual(['capture', 'commit', 'start:120,340,520,expand']);
    expect(THEME_REVEAL_DURATION_MS).toBe(520);
    expect(mocks.start).toHaveBeenCalledWith(120, 340, 520, 'expand');
    expect(isThemeTransitionLocked()).toBe(false);
  });

  it('(a) 无 origin 时传 -1, -1，由原生侧回退窗口中心', async () => {
    installRafStub();
    const commit = vi.fn();
    const pending = runThemeTransition({ commit });
    await settle();
    expect(commit).toHaveBeenCalledTimes(1);
    await flushFrame();
    await flushFrame();
    await pending;
    expect(mocks.start).toHaveBeenCalledWith(-1, -1, 520, 'expand');
  });

  it('(a) 显式传入 shrink 方向时原样透传给原生桥接', async () => {
    installRafStub();
    const commit = vi.fn();
    const pending = runThemeTransition({
      origin: { x: 20, y: 30 },
      direction: 'shrink',
      commit,
    });
    await settle();
    await flushFrame();
    await flushFrame();
    await pending;
    expect(mocks.start).toHaveBeenCalledWith(20, 30, 520, 'shrink');
  });

  it('(b) 同明暗切换（浅色系统下 light → system）同步更新，不触发快照与揭幕', async () => {
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'light', persistMode });
    expect(value.isDark).toBe(false);

    value.setThemeMode('system', { origin: { x: 10, y: 20 }, reducedMotion: false });

    const after = renderProvider({ initialMode: 'light', persistMode });
    expect(after.themeMode).toBe('system');
    expect(after.isDark).toBe(false);
    expect(persistMode).toHaveBeenCalledWith('system');
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();

    await settle();
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(isThemeTransitionLocked()).toBe(false);
  });

  it('(c) reducedMotion: true 直接跳过原生动画，状态同步落定', async () => {
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'light', persistMode });

    value.setThemeMode('dark', { origin: { x: 5, y: 6 }, reducedMotion: true });

    const after = renderProvider({ initialMode: 'light', persistMode });
    expect(after.isDark).toBe(true);
    expect(persistMode).toHaveBeenCalledWith('dark');

    await settle();
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(isThemeTransitionLocked()).toBe(false);
  });

  it('(d) 快照返回 false 时静默降级：状态与持久化照常生效，锁被释放', async () => {
    mocks.capture.mockResolvedValue(false);
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'light', persistMode });

    value.setThemeMode('dark', { origin: { x: 5, y: 6 }, reducedMotion: false });
    await settle();

    const after = renderProvider({ initialMode: 'light', persistMode });
    expect(after.isDark).toBe(true);
    expect(persistMode).toHaveBeenCalledWith('dark');
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(isThemeTransitionLocked()).toBe(false);
  });

  it('(d) 快照抛出异常时静默降级：状态与持久化照常生效，锁被释放', async () => {
    mocks.capture.mockRejectedValue(new Error('snapshot failed'));
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'light', persistMode });

    value.setThemeMode('dark', { origin: { x: 5, y: 6 }, reducedMotion: false });
    await settle();

    const after = renderProvider({ initialMode: 'light', persistMode });
    expect(after.isDark).toBe(true);
    expect(persistMode).toHaveBeenCalledWith('dark');
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(isThemeTransitionLocked()).toBe(false);
  });

  it('(e) 单飞锁：锁定期间再次 runThemeTransition 直接提交，不抓快照、不叠加第二层', async () => {
    const commit = vi.fn();
    expect(acquireThemeTransitionLock()).toBe(true);
    expect(isThemeTransitionLocked()).toBe(true);

    await runThemeTransition({ origin: { x: 1, y: 2 }, commit });

    expect(commit).toHaveBeenCalledTimes(1);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('(e) 单飞锁：锁定期间带 options 点击被安全忽略，随后单参 setThemeMode 取消在途过渡并同步落定新状态', async () => {
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'light', persistMode });
    expect(acquireThemeTransitionLock()).toBe(true);

    value.setThemeMode('dark', { origin: { x: 5, y: 6 }, reducedMotion: false });

    const ignored = renderProvider({ initialMode: 'light', persistMode });
    expect(ignored.isDark).toBe(false);
    expect(ignored.themeMode).toBe('light');
    expect(persistMode).not.toHaveBeenCalled();
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(isThemeTransitionLocked()).toBe(true);

    ignored.setThemeMode('dark');

    const after = renderProvider({ initialMode: 'light', persistMode });
    expect(after.isDark).toBe(true);
    expect(after.themeMode).toBe('dark');
    expect(persistMode).toHaveBeenCalledTimes(1);
    expect(persistMode).toHaveBeenCalledWith('dark');
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(isThemeTransitionLocked()).toBe(false);
  });

  it('(e) 单飞锁：带 options 锁定期间连点被忽略，不会倒挂旧主题状态', async () => {
    installRafStub();
    let resolveCapture: ((ok: boolean) => void) | null = null;
    mocks.capture.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCapture = resolve;
        }),
    );
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'light', persistMode });

    value.setThemeMode('dark', { origin: { x: 1, y: 1 }, reducedMotion: false });
    expect(isThemeTransitionLocked()).toBe(true);
    expect(resolveCapture).not.toBeNull();

    // 第一次 capture 仍处于 pending、锁已持有：第二次带 options 快速点击切回 light 直接返回。
    value.setThemeMode('light', { origin: { x: 2, y: 2 }, reducedMotion: false });
    const during = renderProvider({ initialMode: 'light', persistMode });
    expect(during.themeMode).toBe('light');
    expect(persistMode).not.toHaveBeenCalled();
    expect(mocks.capture).toHaveBeenCalledTimes(1);

    resolveCapture!(true);
    await settle();
    const after = renderProvider({ initialMode: 'light', persistMode });
    expect(after.themeMode).toBe('dark');
    expect(after.isDark).toBe(true);
    expect(persistMode).toHaveBeenCalledTimes(1);
    expect(persistMode).toHaveBeenCalledWith('dark');

    await flushFrame();
    await flushFrame();
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(isThemeTransitionLocked()).toBe(false);
  });

  it('(e) 单飞锁：单参无 options 在过渡锁内取消旧过渡并同步落定，旧快照晚到不覆盖新状态', async () => {
    let resolveCapture: ((ok: boolean) => void) | null = null;
    mocks.capture.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCapture = resolve;
        }),
    );
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'dark', persistMode });

    value.setThemeMode('light', { origin: { x: 1, y: 1 }, reducedMotion: false });
    expect(isThemeTransitionLocked()).toBe(true);
    expect(resolveCapture).not.toBeNull();

    value.setThemeMode('dark');
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(isThemeTransitionLocked()).toBe(false);
    const immediately = renderProvider({ initialMode: 'dark', persistMode });
    expect(immediately.themeMode).toBe('dark');
    expect(persistMode).toHaveBeenCalledTimes(1);
    expect(persistMode).toHaveBeenCalledWith('dark');

    // 旧 capture 晚到：不得再提交旧主题、不得播放揭幕。
    resolveCapture!(true);
    await settle();

    const after = renderProvider({ initialMode: 'dark', persistMode });
    expect(after.themeMode).toBe('dark');
    expect(after.isDark).toBe(true);
    expect(persistMode).toHaveBeenCalledTimes(1);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('(e) 单飞锁：双 rAF 期间取消后不再揭幕，旧过渡 finally 不误释放新一轮锁', async () => {
    installRafStub();
    const commit = vi.fn();
    const pending = runThemeTransition({ origin: { x: 1, y: 2 }, commit });
    await settle();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(rafQueue).toHaveLength(1);
    expect(isThemeTransitionLocked()).toBe(true);

    cancelThemeTransition();
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(isThemeTransitionLocked()).toBe(false);

    // 立即开启新一轮过渡锁。
    expect(acquireThemeTransitionLock()).toBe(true);

    await flushFrame();
    await pending;

    expect(mocks.start).not.toHaveBeenCalled();
    expect(isThemeTransitionLocked()).toBe(true);
  });

  it('(e) 单飞锁 980ms 兜底定时器到点自动解锁', () => {
    vi.useFakeTimers();
    expect(THEME_TRANSITION_LOCK_FALLBACK_MS).toBe(980);
    expect(acquireThemeTransitionLock()).toBe(true);

    vi.advanceTimersByTime(THEME_TRANSITION_LOCK_FALLBACK_MS - 1);
    expect(isThemeTransitionLocked()).toBe(true);

    vi.advanceTimersByTime(1);
    expect(isThemeTransitionLocked()).toBe(false);
    expect(acquireThemeTransitionLock()).toBe(true);
  });

  it('(f) AppState 离开前台（background / inactive）触发 cancelThemeReveal 并释放单飞锁', () => {
    renderProvider({ initialMode: 'light', persistMode: vi.fn(() => Promise.resolve()) });
    expect(mocks.harness.appStateHandlers).toHaveLength(1);
    const handler = mocks.harness.appStateHandlers[0]!;

    expect(acquireThemeTransitionLock()).toBe(true);
    handler('background');
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(isThemeTransitionLocked()).toBe(false);

    expect(acquireThemeTransitionLock()).toBe(true);
    handler('inactive');
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
    expect(isThemeTransitionLocked()).toBe(false);

    handler('active');
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
  });

  it('(f) cancelThemeTransition 原生取消失败时静默忽略并释放单飞锁', () => {
    mocks.cancel.mockImplementation(() => {
      throw new Error('native missing');
    });
    expect(acquireThemeTransitionLock()).toBe(true);

    expect(() => cancelThemeTransition()).not.toThrow();

    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(isThemeTransitionLocked()).toBe(false);
  });
});

describe('extractTouchOrigin 边界', () => {
  it('正常事件返回 { x, y }，空事件或非有限坐标返回 undefined', () => {
    const normal = {
      nativeEvent: { pageX: 12.5, pageY: 34 },
    } as unknown as GestureResponderEvent;
    expect(extractTouchOrigin(normal)).toEqual({ x: 12.5, y: 34 });

    expect(extractTouchOrigin(null)).toBeUndefined();
    expect(extractTouchOrigin(undefined)).toBeUndefined();
    expect(extractTouchOrigin({} as unknown as GestureResponderEvent)).toBeUndefined();

    const nanEvent = {
      nativeEvent: { pageX: Number.NaN, pageY: 1 },
    } as unknown as GestureResponderEvent;
    expect(extractTouchOrigin(nanEvent)).toBeUndefined();

    const infiniteEvent = {
      nativeEvent: { pageX: 1, pageY: Number.POSITIVE_INFINITY },
    } as unknown as GestureResponderEvent;
    expect(extractTouchOrigin(infiniteEvent)).toBeUndefined();

    const wrongTypeEvent = {
      nativeEvent: { pageX: '1', pageY: 2 },
    } as unknown as GestureResponderEvent;
    expect(extractTouchOrigin(wrongTypeEvent)).toBeUndefined();
  });
});

describe('ThemeProvider 双向揭幕方向透传', () => {
  it('浅→深切换透传 expand（入夜向外漫开）', async () => {
    installRafStub();
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'light', persistMode });
    expect(value.isDark).toBe(false);

    value.setThemeMode('dark', { origin: { x: 12, y: 34 }, reducedMotion: false });
    await settle();
    await flushFrame();
    await flushFrame();

    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.start).toHaveBeenCalledWith(12, 34, 520, 'expand');
    expect(isThemeTransitionLocked()).toBe(false);
  });

  it('深→浅切换透传 shrink（回昼向太阳键收拢）', async () => {
    installRafStub();
    const persistMode = vi.fn(() => Promise.resolve());
    const value = renderProvider({ initialMode: 'dark', persistMode });
    expect(value.isDark).toBe(true);

    value.setThemeMode('light', { origin: { x: 300, y: 40 }, reducedMotion: false });
    await settle();
    await flushFrame();
    await flushFrame();

    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.start).toHaveBeenCalledWith(300, 40, 520, 'shrink');
    expect(isThemeTransitionLocked()).toBe(false);
  });
});

describe('Kotlin 原生双向揭幕源码契约', () => {
  function readKotlin(relativePath: string): string {
    const url = new URL(relativePath, import.meta.url);
    const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    return readFileSync(filePath, 'utf8');
  }

  const overlaySource = readKotlin(
    '../../../modules/glint-theme-reveal/android/src/main/java/com/glint/themereveal/ThemeRevealOverlayView.kt',
  );
  const moduleSource = readKotlin(
    '../../../modules/glint-theme-reveal/android/src/main/java/com/glint/themereveal/GlintThemeRevealModule.kt',
  );

  it('OverlayView 具备 revealStarted 防首帧闪露与双向恒定羽化', () => {
    expect(overlaySource).toContain('revealStarted');
    expect(overlaySource).toContain('maxRadius + featherPx');
    expect(overlaySource).toContain('PorterDuff.Mode.DST_OUT');
    expect(overlaySource).toContain('PorterDuff.Mode.DST_IN');
    expect(overlaySource).toContain('canvas.drawRect(');
    expect(overlaySource).not.toContain('BlurMaskFilter');
    expect(overlaySource).toContain('PathInterpolator(0.22f, 1f, 0.36f, 1f)');
    expect(overlaySource).toContain('enum class RevealDirection { EXPAND, SHRINK }');
    expect(overlaySource).toContain('ringStops[0] = innerStop');
    expect(overlaySource).not.toContain('ringStops[0] = 0f');
  });

  it('SHRINK 分支在绘制快照前具备 currentRadius <= 0f 早退 return', () => {
    const onDrawStart = overlaySource.indexOf('override fun onDraw');
    expect(onDrawStart).toBeGreaterThan(-1);
    const shrinkGuard = overlaySource.indexOf(
      'direction == RevealDirection.SHRINK && currentRadius <= 0f',
      onDrawStart,
    );
    expect(shrinkGuard).toBeGreaterThan(onDrawStart);
    const returnIdx = overlaySource.indexOf('return', shrinkGuard);
    expect(returnIdx).toBeGreaterThan(shrinkGuard);
    const drawIdx = overlaySource.indexOf(
      'canvas.drawBitmap(snapshot, 0f, 0f, null)',
      returnIdx,
    );
    expect(drawIdx).toBeGreaterThan(returnIdx);
  });

  it('OverlayView release() 显式清空 shader 缓存与状态', () => {
    const releaseStart = overlaySource.indexOf('fun release()');
    expect(releaseStart).toBeGreaterThan(-1);
    const releaseBlock = overlaySource.slice(releaseStart);
    expect(releaseBlock).toContain('maskPaint.shader = null');
    expect(releaseBlock).toContain('ringPaint.shader = null');
    expect(releaseBlock).toContain('lastMaskRadius = -1f');
    expect(releaseBlock).toContain('lastRingRadius = -1f');
    expect(releaseBlock).toContain('lastRingPeakAlpha = -1');
    expect(releaseBlock).toContain('revealStarted = false');
  });

  it('Module 具备 1-VSync postOnAnimation 对齐与单次 Promise 结算防悬挂守卫', () => {
    expect(moduleSource).toContain('postOnAnimation');
    expect(moduleSource).toContain('removeCallbacks');
    expect(moduleSource).toContain('RevealPromiseGuard');
    expect(moduleSource).toContain('resolveOnce(false)');
    expect(moduleSource).toContain('resolveOnce(completed)');
    expect(moduleSource).toContain('activePromiseGuard === guard && overlay === current');
    expect(moduleSource).toContain('clearPendingStart');
    expect(moduleSource).toContain('if (durationMs <= 0) 520 else durationMs.coerceAtMost(2000)');
    expect(moduleSource).toContain('direction == "shrink"');
  });
});
