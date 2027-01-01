/**
 * 应用根级后台听书 Hook（VAN-427 ~ VAN-432 独立审核返修）。
 *
 * 在 `app/index.tsx` 顶层挂载一次：即使阅读器已退出 / 正在查阅模式 / 正在看另一本书，
 * 也持续接管原生听书事件——按书归属排空听书秒数，并在后台无缝续播下一章。
 */
import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

import {
  addTtsChapterCompletedListener,
  addTtsStateChangedListener,
  drainTtsListeningSecondsByBook,
  getTtsPlaybackSnapshot,
  restoreTtsListeningSeconds,
  startPlayback,
} from '../../modules/glint-tts/src';
import { showPillToast } from '../components';
import { getTtsPreferences } from '../db/app-meta';
import { getMobileDatabase } from '../db/init';
import {
  loadReaderSession,
  recordActiveReadingTime,
  saveReaderProgress,
} from '../db/reader-store';
import {
  clearTtsFollowIntent,
  continueTtsToNextChapterInBackground,
  flushTtsListeningSecondsByBook,
  isReaderExitingForTts,
  reconcileBackgroundTtsBookOwnership,
  type BackgroundTtsBookOwnership,
  type ContinueTtsInBackgroundDeps,
  type FlushTtsListeningDeps,
} from './background-tts-coordinator';

/** `useBackgroundTts` 入参。 */
export interface UseBackgroundTtsOptions {
  /** 当前真正处于前台阅读会话中的 bookId（查阅模式 / 未打开阅读器时传 null）。 */
  readonly activeReadingBookId: string | null;
  /** 听书秒数或阅读奖励变化后的宿主刷新回调。 */
  readonly onStatsChanged?: () => void;
}

export function useBackgroundTts(options: UseBackgroundTtsOptions): void {
  const activeBookIdRef = useRef<string | null>(options.activeReadingBookId);
  activeBookIdRef.current = options.activeReadingBookId;
  const onStatsChangedRef = useRef<(() => void) | undefined>(options.onStatsChanged);
  onStatsChangedRef.current = options.onStatsChanged;

  useEffect(() => {
    const handleReward = (): void => {
      showPillToast({ message: '今日有效阅读满三分钟', kind: 'score', points: '+2' });
      onStatsChangedRef.current?.();
    };
    const flushDeps: FlushTtsListeningDeps = {
      getDatabase: getMobileDatabase,
      drainListeningSecondsByBook: drainTtsListeningSecondsByBook,
      restoreListeningSeconds: restoreTtsListeningSeconds,
      recordActiveReadingTime,
      onReward: handleReward,
      onFlushed: () => {
        onStatsChangedRef.current?.();
      },
    };
    const continueDeps: ContinueTtsInBackgroundDeps = {
      getDatabase: getMobileDatabase,
      loadReaderSession,
      saveReaderProgress,
      getTtsPreferences,
      getPlaybackSnapshot: getTtsPlaybackSnapshot,
      startPlayback,
    };
    const flushAll = (): Promise<void> => flushTtsListeningSecondsByBook(flushDeps);

    let ownership: BackgroundTtsBookOwnership = { bookId: null, sessionId: null };
    const chapterSubscription = addTtsChapterCompletedListener((event) => {
      // 章尾统一排空全部按书听书秒数并刷新宿主统计。
      void flushAll().then(() => {
        onStatsChangedRef.current?.();
      });
      // 阅读器未打开 / 查阅模式 / 正在退出交接 / 正在看另一本书：由应用根协调器后台续播下一章。
      if (
        activeBookIdRef.current !== event.bookId ||
        isReaderExitingForTts(event.bookId)
      ) {
        void continueTtsToNextChapterInBackground(event, continueDeps);
      }
    });
    const stateSubscription = addTtsStateChangedListener((event) => {
      if (
        event.state === 'paused' ||
        event.state === 'stopped' ||
        event.state === 'idle' ||
        event.state === 'error'
      ) {
        void flushAll();
      }
      // 归属协调只更新活跃书归属并清理过期书意图；时长排空不受过期会话号拦截。
      const reconciled = reconcileBackgroundTtsBookOwnership(ownership, event);
      if (reconciled.clearBookId !== null) {
        clearTtsFollowIntent(reconciled.clearBookId);
      }
      ownership = reconciled.ownership;
    });
    const appStateSubscription = AppState.addEventListener('change', () => {
      void flushAll();
    });
    const interval = setInterval(() => {
      void flushAll();
    }, 15000);

    return () => {
      chapterSubscription.remove();
      stateSubscription.remove();
      appStateSubscription.remove();
      clearInterval(interval);
    };
  }, []);
}
