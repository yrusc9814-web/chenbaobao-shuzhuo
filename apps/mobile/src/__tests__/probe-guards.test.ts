/**
 * 开发探针深链拦截测试（P2-E）。
 *
 * 验证三个探针路由在 `__DEV__ = false`（正式包）时直接返回 `<Redirect href="/" />`，
 * 不执行任何内部探针 Hooks，也不渲染探针 UI；并静态核对 Hooks 规则未被破坏。
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockRedirect, mockUseTheme, mockUseSafeAreaInsets } = vi.hoisted(() => ({
  mockRedirect: vi.fn((props: { href: string }) => ({ type: 'Redirect', props })),
  mockUseTheme: vi.fn(() => ({
    colors: {
      baize: '#0E3B2C',
      baizeHairline: 'rgba(255,255,255,0.13)',
      onBaize: '#FFFFFF',
      onBaize2: '#A9C4B7',
      onBaize3: '#6E9483',
      sheet: '#FFFFFF',
      wash: '#F4F2EC',
      hairline: '#E9E7E1',
      ink: '#17171A',
      ink2: '#5E6064',
      ink3: '#9A9CA1',
      link: '#3B36D9',
      key: '#1B1B1F',
      keyText: '#FFFFFF',
      warning: '#C9500F',
      poster: {
        rust: '#C9500F',
        cobalt: '#2457E6',
        leaf: '#1F7A4D',
      },
    },
    isDark: false,
  })),
  mockUseSafeAreaInsets: vi.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })),
}));

vi.mock('expo-router', () => ({
  Link: () => null,
  Redirect: mockRedirect,
}));
vi.mock('expo-status-bar', () => ({
  StatusBar: () => null,
}));
vi.mock('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: 'active' },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
  PixelRatio: { get: () => 2 },
  Pressable: () => null,
  ScrollView: () => null,
  StyleSheet: {
    create: (styles: Record<string, unknown>) => styles,
    absoluteFillObject: {},
  },
  Text: () => null,
  View: () => null,
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: mockUseSafeAreaInsets,
}));
vi.mock('react-native-gesture-handler', () => ({
  Gesture: {
    Pan: () => {
      const builder = {
        onBegin: () => builder,
        onUpdate: () => builder,
        onEnd: () => builder,
        onFinalize: () => builder,
      };
      return builder;
    },
  },
  GestureDetector: () => null,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: () => null },
  Easing: { out: () => (x: number) => x, quad: (x: number) => x, cubic: (x: number) => x },
  cancelAnimation: () => undefined,
  runOnJS: (fn: unknown) => fn,
  useAnimatedStyle: (fn: () => unknown) => fn(),
  useReducedMotion: () => false,
  useSharedValue: (initial: number) => ({ value: initial }),
  withTiming: (value: number) => value,
}));
vi.mock('@shopify/react-native-skia', () => ({
  Canvas: () => null,
  Circle: () => null,
  Group: () => null,
  Image: () => null,
  makeImageFromView: async () => null,
}));
vi.mock('@gorhom/bottom-sheet', () => ({
  default: () => null,
  BottomSheetBackdrop: () => null,
  BottomSheetScrollView: () => null,
  BottomSheetTextInput: () => null,
}));
vi.mock('../theme', () => ({
  SerifText: () => null,
  useTheme: mockUseTheme,
}));
vi.mock('../reader/CurlPageOverlay', () => ({
  CurlPageOverlay: () => null,
}));
vi.mock('../reader/ReaderBodyText', () => ({
  ReaderBodyText: () => null,
}));
vi.mock('../reader/curl-shader', () => ({
  compileCurlRuntimeEffect: () => null,
}));
vi.mock('../reader/page-snapshot-pool', () => ({
  createPageSnapshotPool: () => ({}),
  estimatePageSnapshotBytes: () => 0,
  resolveSnapshotSlotBudget: () => 2,
}));

import ReaderProbeScreen from '../../app/reader-probe';
import SafeAreaProbeScreen from '../../app/safe-area-probe';
import SheetProbeScreen from '../../app/sheet-probe';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

const PROBE_CASES = [
  { name: 'reader-probe', file: '../../app/reader-probe.tsx', Screen: ReaderProbeScreen, inner: 'ReaderProbeScreenContent' },
  { name: 'safe-area-probe', file: '../../app/safe-area-probe.tsx', Screen: SafeAreaProbeScreen, inner: 'SafeAreaProbeScreenContent' },
  { name: 'sheet-probe', file: '../../app/sheet-probe.tsx', Screen: SheetProbeScreen, inner: 'SheetProbeScreenContent' },
] as const;

describe('探针路由深链拦截（__DEV__ 守卫）', () => {
  const g = globalThis as { __DEV__?: boolean };
  let originalDev: boolean | undefined;

  beforeEach(() => {
    originalDev = g.__DEV__;
    vi.clearAllMocks();
  });

  afterEach(() => {
    g.__DEV__ = originalDev;
  });

  for (const probe of PROBE_CASES) {
    it(`${probe.name}: __DEV__ = false 时重定向到 "/" 且不调用探针内部 Hooks`, () => {
      g.__DEV__ = false;
      const element = probe.Screen() as unknown as {
        type: unknown;
        props: { href: string };
      };
      expect(element.type).toBe(mockRedirect);
      expect(element.props).toEqual({ href: '/' });
      expect(mockUseTheme).not.toHaveBeenCalled();
      expect(mockUseSafeAreaInsets).not.toHaveBeenCalled();
    });

    it(`${probe.name}: __DEV__ = true 时委托渲染 ${probe.inner} 而非 Redirect`, () => {
      g.__DEV__ = true;
      const element = probe.Screen() as unknown as {
        type: { name?: string };
      };
      expect(element.type).not.toBe(mockRedirect);
      expect(typeof element.type).toBe('function');
      expect(element.type.name).toBe(probe.inner);
    });

    it(`${probe.name}: 外层壳组件在 if (!__DEV__) 返回前零 Hooks 调用`, () => {
      const source = readSource(probe.file);
      const start = source.indexOf('export default function ');
      expect(start).toBeGreaterThan(-1);
      const end = source.indexOf(`function ${probe.inner}(`, start);
      expect(end).toBeGreaterThan(start);
      const shell = source.slice(start, end);
      expect(shell).toContain('if (!__DEV__) {');
      expect(shell).toContain('return <Redirect href="/" />;');
      expect(shell).not.toMatch(/\buse[A-Z]\w*\s*\(/);
    });
  }
});
