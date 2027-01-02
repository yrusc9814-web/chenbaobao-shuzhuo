/**
 * 全局外观主题 Context。
 *
 * 职责：
 * - 管理 `light | dark | system` 三档用户偏好并结合系统外观解析最终色板；
 * - 挂载后静默读取 `app_meta` 持久化值，绝不阻塞首屏渲染；
 * - 切换时立即更新状态实现无闪烁瞬切，再异步落盘，持久化失败静默吞掉。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import * as ReactNative from 'react-native';

import { isNativeThemeRevealAvailable } from '../../modules/glint-theme-reveal/src';
import {
  DEFAULT_APP_THEME_MODE,
  getAppThemeMode,
  isAppThemeMode,
  setAppThemeMode,
  type AppThemeMode,
} from '../db/app-meta';
import { getThemeColors, resolveThemeMode, type ResolvedThemeScheme } from './theme-mode';
import {
  cancelThemeTransition,
  isThemeTransitionLocked,
  runThemeTransition,
  type ThemeTransitionOptions,
} from './theme-transition';
import { lightColors, type ThemeColors } from './tokens';

export type { ThemeTransitionOptions, ThemeTransitionOrigin } from './theme-transition';

/** 主题 Context 对外暴露的值。 */
export interface ThemeContextValue {
  readonly themeMode: AppThemeMode;
  readonly resolvedScheme: ResolvedThemeScheme;
  readonly isDark: boolean;
  readonly colors: ThemeColors;
  readonly paperStatusBarStyle: 'light' | 'dark';
  /** 首次从本地持久化完成读取（或失败降级完成）后为 true。 */
  readonly hydrated: boolean;
  readonly setThemeMode: (nextMode: AppThemeMode, options?: ThemeTransitionOptions) => void;
}

const DEFAULT_THEME_CONTEXT_VALUE: ThemeContextValue = {
  themeMode: DEFAULT_APP_THEME_MODE,
  resolvedScheme: 'light',
  isDark: false,
  colors: lightColors,
  paperStatusBarStyle: 'dark',
  hydrated: true,
  setThemeMode: () => undefined,
};

const ThemeContext = createContext<ThemeContextValue>(DEFAULT_THEME_CONTEXT_VALUE);

/** `ThemeProvider` 属性。 */
export interface ThemeProviderProps {
  readonly initialMode?: AppThemeMode;
  readonly persistMode?: (mode: AppThemeMode) => Promise<void> | void;
  readonly children: ReactNode;
}

/** 全局主题提供者：默认浅色，挂载后异步读取本地持久化设置并通知 hydrated。 */
export function ThemeProvider({
  initialMode,
  persistMode,
  children,
}: ThemeProviderProps): React.JSX.Element {
  const systemScheme = ReactNative.useColorScheme();
  const safeInitialMode =
    initialMode !== undefined && isAppThemeMode(initialMode)
      ? initialMode
      : DEFAULT_APP_THEME_MODE;
  const [themeMode, setThemeModeState] = useState<AppThemeMode>(safeInitialMode);
  const [hydrated, setHydrated] = useState<boolean>(initialMode !== undefined);
  const userOverrodeRef = useRef(false);
  const writeSeqRef = useRef(0);

  useEffect(() => {
    if (initialMode !== undefined) {
      setHydrated(true);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const { initMobileLocalDatabase } = await import('../db/init');
        const initResult = await initMobileLocalDatabase();
        if (!initResult.ok || cancelled || userOverrodeRef.current) {
          return;
        }
        const savedMode = await getAppThemeMode(initResult.driver);
        if (cancelled || userOverrodeRef.current) {
          return;
        }
        setThemeModeState(savedMode);
      } catch {
        // 读取失败静默保持默认主题，绝不阻塞或崩溃首屏。
      } finally {
        if (!cancelled) {
          setHydrated(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialMode]);

  useEffect(() => {
    let subscription: { remove?: () => void } | undefined;
    try {
      // 惰性读取 AppState：单测 mock 未提供该导出时直接跳过订阅。
      const appState = (
        ReactNative as {
          AppState?: {
            addEventListener?: (
              type: 'change',
              handler: (nextState: string) => void,
            ) => { remove?: () => void } | undefined;
          };
        }
      ).AppState;
      subscription = appState?.addEventListener?.('change', (nextState) => {
        if (nextState !== 'active') {
          cancelThemeTransition();
        }
      });
    } catch {
      subscription = undefined;
    }
    return () => {
      try {
        subscription?.remove?.();
      } catch {
        // 退订失败静默忽略。
      }
    };
  }, []);

  const setThemeMode = useCallback(
    (nextMode: AppThemeMode, options?: ThemeTransitionOptions) => {
      const safeMode = isAppThemeMode(nextMode) ? nextMode : DEFAULT_APP_THEME_MODE;
      const locked = isThemeTransitionLocked();
      if (options !== undefined && locked) {
        // 520ms 揭幕窗口内的带 options UI 连点：忽略重入，不更新状态、不持久化。
        return;
      }
      userOverrodeRef.current = true;
      setHydrated(true);
      // 提交 React 状态并异步持久化（与既有单参行为完全等价）。
      const commit = () => {
        const seq = ++writeSeqRef.current;
        setThemeModeState(safeMode);
        if (persistMode !== undefined) {
          if (seq !== writeSeqRef.current) {
            return;
          }
          void Promise.resolve(persistMode(safeMode)).catch(() => undefined);
          return;
        }
        void (async () => {
          try {
            const { getMobileDatabase, initMobileLocalDatabase } = await import('../db/init');
            if (seq !== writeSeqRef.current) {
              return;
            }
            const existing = getMobileDatabase();
            if (existing !== null) {
              await setAppThemeMode(existing, safeMode);
              return;
            }
            const initResult = await initMobileLocalDatabase();
            if (initResult.ok && seq === writeSeqRef.current) {
              await setAppThemeMode(initResult.driver, safeMode);
            }
          } catch {
            // 持久化异常静默吞掉，绝不影响界面交互。
          }
        })();
      };
      if (options === undefined && locked) {
        // 无 options 的编程式切换：取消在途揭幕并同步落定最新状态，不再发起新揭幕。
        cancelThemeTransition();
        commit();
        return;
      }
      const prevResolved = resolveThemeMode(themeMode, systemScheme);
      const nextResolved = resolveThemeMode(safeMode, systemScheme);
      const canReveal =
        prevResolved !== nextResolved &&
        options?.reducedMotion !== true &&
        isNativeThemeRevealAvailable();
      if (canReveal) {
        const direction = nextResolved === 'dark' ? 'expand' : 'shrink';
        void runThemeTransition({ origin: options?.origin, direction, commit });
        return;
      }
      commit();
    },
    [persistMode, themeMode, systemScheme],
  );

  const value = useMemo<ThemeContextValue>(() => {
    const resolvedScheme = resolveThemeMode(themeMode, systemScheme);
    const isDark = resolvedScheme === 'dark';
    return {
      themeMode,
      resolvedScheme,
      isDark,
      colors: getThemeColors(resolvedScheme),
      paperStatusBarStyle: isDark ? 'light' : 'dark',
      hydrated,
      setThemeMode,
    };
  }, [themeMode, systemScheme, hydrated, setThemeMode]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/** 读取当前外观主题 Context（脱离 Provider 时安全回退至浅色默认值）。 */
export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

/** 读取主题偏好是否已完成首次本地持久化读取。 */
export function useThemeHydrated(): boolean {
  return useContext(ThemeContext).hydrated;
}
