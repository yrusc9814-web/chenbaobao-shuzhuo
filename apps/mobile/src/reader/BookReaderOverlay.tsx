/**
 * 全屏沉浸式轻阅读器（VAN-241 / VAN-242）。
 *
 * 结构（360×800 dp 舒适精简）：
 * - 顶栏：不透明纸色实底 + `insets.top` + 底部发丝线；左返回圆键、中间书名 / 章名、
 *   右「目录」与「Aa」；正文上滚绝不与状态栏时间电量撞字；
 * - 正文：`FlatList` 单份渲染（绝不复制成两棵大列表），系统默认无衬线排长正文，
 *   字号 14~28、行高 1.68 倍；章节眉题与标题用衬线；尾行上一章 / 下一章；
 * - 段落操作：轻点 / 长按段落打开底部「段落操作与想法面板」，收藏金句、共享给书友、
 *   写想法、软删除划线全部经 `db/highlight-store` 单事务原子落库；
 * - 批注分桶：同章同哈希的划线精准挂在段落旁；版本升级 / 章节改写的旧划线
 *   自动进「本章批注汇总」，绝不跑全文搜索、绝不错位挂段；
 * - 外观面板：三档纸色胶囊（纯白 / 暖米 / 夜读）、数字字号步进器、从头重读二次确认；
 * - 目录面板：全书活跃章节，当前章高亮，点击立即切章并收起；
 * - 纸色切换：只挂一层 `pointerEvents="none"` 的旧纸色纯色覆盖层 200ms 淡出
 *   （减弱动态 150ms），带 `generationRef` + `setTimeout(duration + 80)` 强制卸载兜底；
 * - 前台计时：阅读器打开且 AppState 为 active 时每秒累计，切后台立刻停止并 flush；
 *   当日累计跨过 180 秒时弹「今日有效阅读满三分钟 +2」灵动胶囊（由服务层去重），
 *   领奖后回到 5 秒批处理刷库，不再每秒写库；
 * - 原书依据只读查阅（`evidence_preview`）：顶部常驻返回条 + 目标段落依据标识，
 *   隐藏从头重读，组件层与数据库层双重拦截，`resume` / `furthest` / 滚动偏移与
 *   `sync_outbox` 零改动。
 *
 * 红线：
 * - 长正文 `<SansText maxFontSizeMultiplier={0}>`，绝不指定 fontFamily；
 * - 章节标题 `<SerifText>` 不传 fontWeight，绝不 `as any`；
 * - 圆角视图不跨渲染动态增删 `borderWidth`（本文件所有描边宽度恒定，只变颜色；
 *   唯一例外是面板底卡不设 `overflow: 'hidden'`，仅用两个恒定圆角）；
 * - 本组件以 `absoluteFill` in-tree 挂载（非 Modal），胶囊提示永远在它之上。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import {
  AppState,
  FlatList,
  InteractionManager,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type AppStateStatus,
  type ListRenderItemInfo,
  type TextStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowLeft, ChevronLeft, ChevronRight, X } from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import {
  darkColors,
  lightColors,
  radii,
  readerPaperThemes,
  SansText,
  SerifText,
  useTheme,
  type ReaderPaperKey,
  type ReaderPaperTheme,
} from '../theme';
import { showPillToast } from '../components';
import { getErrorCopy, resolveHostAiFetch } from '@glint/core';
import {
  askReaderPassageCompanion,
  buildSurroundingContext,
  expoSecureSecretStore,
  formatCompanionNoteBody,
  readPublicAiSettings,
  type AiCompanionOutcome,
} from '../ai';
import { bucketPeerChapterHighlights, describePeerHighlightNote } from '../club/peer-highlights';
import { readClubMemberProfile } from '../sync/club-config-store';
import { fetchBookPeerHighlights } from '../sync/club-session-service';
import type { ClubPeerHighlight } from '../sync/club-api-client';
import { AiCompanionSheet } from './AiCompanionSheet';
import { ReaderBodyText } from './ReaderBodyText';
import {
  PagedReaderView,
  type PagedReaderNavigation,
  type PagedReaderPageInfo,
} from './PagedReaderView';
import {
  canShowPagedGuide,
  resolvePagedGuideAfterSeenCheck,
  resolvePagedGuideDismiss,
  resolvePagedGuideVisibility,
  type PagedGuideState,
} from './paged-guide-state';
import {
  createReaderFontsController,
  customReaderFontId,
  doesReaderFontSupportIdeographicSpace,
  INITIAL_READER_FONTS,
  isBundledReaderFontLoaded,
  preloadBundledReaderFont,
  READER_FONT_OPTIONS,
  readerBodyFontStyle,
  type ReaderFontApplyResult,
  type ReaderFontsState,
} from './reader-fonts';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from '../components/motion/ReducedMotionContext';
import { getMobileDatabase } from '../db/init';
import {
  DEFAULT_READER_SPACING_PRESET,
  READER_SPACING_PRESETS,
  getReaderPagedGuideSeen,
  getTtsPreferences,
  isReaderSpacingPreset,
  markReaderPagedGuideSeen,
  setTtsPreferences,
  type ReaderFontFamily,
  type ReaderSpacingPreset,
} from '../db/app-meta';
import { isPagedTurnMode, type ReaderTurnMode } from '../db/app-meta';
import {
  formatDeviceLocalDate,
  readDailyReadingState,
  recordActiveReadingTime,
  resetReaderProgress,
  saveReaderPaperThemeMode,
  saveReaderProgress,
  saveReaderPreferences,
  type ReaderOpenMode,
  type ReaderSession,
} from '../db/reader-store';
import {
  listChapterHighlights,
  setHighlightFavorite,
  softDeleteHighlight,
  upsertParagraphHighlight,
  type ChapterHighlightRecord,
  type ChapterHighlightsResult,
} from '../db/highlight-store';
import {
  READER_FONT_DEFAULT,
  READER_FONT_MAX,
  READER_FONT_MIN,
  clampChapterIndex,
  clampParagraphIndex,
  clampReaderFontSize,
  resolveChapterSlotIndex,
  resolveEffectiveReaderPaperTheme,
  resolvePaperThemeOnAppDarkChange,
  resolveReaderEntry,
  resolveReaderProgressAnchors,
  stepReaderFontSize,
  type ReaderOpenRequest,
} from './reader-state';
import {
  ChapterNotesPanel,
  ParagraphActionsPanel,
  type ReaderParagraphTarget,
  type ReaderPeerNoteItem,
} from './reader-panels';
import { resolveShareAvailability, SHARE_COPY } from './share-state';
import {
  applyNoteDraftEdit,
  initialNoteDraftState,
  planParagraphNoteSave,
  planParagraphShareToggle,
  reconcileParagraphTargetAfterReload,
  resetNoteDraftForTarget,
  settleNoteDraftAfterSave,
  syncNoteDraftFromUserNote,
  type NoteDraftState,
} from './reader-note-draft';
import { shouldFlushReadingSeconds, listPendingSecondsBuckets, shouldRolloverReadingDate } from './reader-timer';
import {
  approximateCharOffsetFromScrollRatio,
} from './reader-pagination';
import {
  READER_FIRST_LINE_INDENT,
  READER_SPACING_CONFIG,
  classifyChapterParagraphs,
  findScrollSlotForParagraphIndex,
  formatParagraphDisplayText,
  resolveReaderSpacingMetrics,
  shouldIndentParagraph,
} from './reader-typography';
import {
  createScrollRestoreController,
  type ScrollRestoreController,
} from './scroll-restore';
import {
  EMPTY_TTS_DOWNLOADS,
  ReaderAudioKey,
  ReaderTtsFollowPill,
  ReaderTtsMiniBar,
  ReaderTtsPanel,
  TTS_MINI_BAR_HEIGHT,
  type TtsVoiceDownloadState,
} from './ReaderTtsComponents';
import {
  buildTtsChapterParagraphs,
  isTargetInPagedRange,
  isTtsScrollFollowPaused,
  pauseTtsScrollFollow,
  resolveNextChapterSlotForTts,
  resolveRestoredTtsPosition,
  resolveTtsScrollTargetSlot,
  resolveTtsSleepTimerMinutes,
  resolveTtsStartPosition,
  resumeTtsScrollFollow,
  shouldRestoreFromTtsSnapshot,
  splitParagraphForTtsHighlight,
  TTS_SCROLL_FOLLOW_PAUSE_MS,
  type TtsScrollFollowState,
} from './tts-reading-session';
import { resolveTtsHighlightColor, type TtsActiveHighlight } from './tts-highlight-geometry';
import {
  addTtsChapterCompletedListener,
  addTtsErrorListener,
  addTtsProgressListener,
  addTtsSleepTimerFinishedListener,
  addTtsStateChangedListener,
  addTtsVoiceDownloadProgressListener,
  cancelVoiceDownload,
  deleteVoice,
  downloadVoice,
  drainTtsListeningSecondsByBook,
  getTtsPlaybackSnapshot,
  getVoiceStatuses,
  isGlintTtsAvailable,
  nextTtsSentence,
  pausePlayback,
  prevTtsSentence,
  restoreTtsListeningSeconds,
  resumePlayback,
  setTtsSleepTimer as setNativeTtsSleepTimer,
  setTtsSpeed as setNativeTtsSpeed,
  setTtsVoice as setNativeTtsVoice,
  startPlayback,
  stopPlayback,
  stopTtsIfChapterEndGrace,
  type TtsEventSubscription,
  type TtsPlaybackPayload,
  type TtsPlaybackState,
  type TtsSleepTimerPreset,
  type TtsSpeed,
  type TtsVoiceId,
  type TtsVoiceStatus,
} from '../../modules/glint-tts/src';
import {
  normalizeTtsSleepTimer,
  normalizeTtsSpeed,
  normalizeTtsVoiceId,
  resolveVoiceDeletionFallback,
  resolveVoiceSpec,
} from '../tts/tts-voices';
import {
  clearReaderExitingForTts,
  clearTtsFollowIntent,
  flushTtsListeningSecondsByBook,
  inheritTtsFollowIntentSession,
  isTtsFollowDetachedForBook,
  markReaderExitingForTts,
  markTtsFollowAttached,
  markTtsFollowDetached,
} from '../tts/background-tts-coordinator';

/** 三档纸色展示顺序与中文标签。 */
const PAPER_OPTIONS: readonly { readonly key: ReaderPaperKey; readonly label: string }[] = [
  { key: 'white', label: '纯白' },
  { key: 'warm', label: '暖米' },
  { key: 'night', label: '夜读' },
];

/** 字号区间（与 `app_meta` 的持久化口径一致，统一在 reader-state 里定义）。 */
const FONT_MIN = READER_FONT_MIN;
const FONT_MAX = READER_FONT_MAX;
const FONT_DEFAULT = READER_FONT_DEFAULT;
/** 正文左右页边距。 */
const BODY_PADDING_H = 22;
/** 纸色交叉淡化时长。 */
const CROSSFADE_MS = 200;
/** 滚动偏移落盘节流。 */
const SCROLL_FLUSH_MS = 900;
const PAGED_BOUNDARY_COOLDOWN_MS = 1200;
/** 翻页阅读器首次操作指引自动消退时长（3.5 秒，后台 / 遮挡时暂停计时）。 */
const PAGED_GUIDE_DURATION_MS = 3500;
/** 顶栏高度（不含状态栏）。 */
const BAR_HEIGHT = 52;
/** 最小触控热区。 */
const TOUCH = 48;

/** 阅读器外壳句柄：供宿主返回键 / 顶栏统一触发「保存并退出」。 */
export interface BookReaderOverlayHandle {
  /** 保存进度与前台秒数后关闭阅读器。 */
  requestExit: () => void;
  /** 收起内部面板（目录 / 外观 / 段落操作 / 批注汇总）；返回 true 表示确实收起了东西。 */
  closePanel: () => boolean;
  /** 设置页热同步正文字体：只加载必要字体并更新内存态，不重建控制器、不闪回系统字；返回显式三态结果。 */
  syncBodyFont: (family: ReaderFontFamily) => Promise<ReaderFontApplyResult>;
}

/** 阅读器 props。 */
export interface BookReaderOverlayProps {
  readonly session: ReaderSession;
  readonly request: ReaderOpenRequest;
  /** 打开模式：`reading` 正常落库，`evidence_preview` 为只读查阅（VAN-242）。 */
  readonly mode?: ReaderOpenMode;
  /** 关闭阅读器（宿主负责刷新书籍统计）。 */
  readonly onClose: () => void;
  /** 纸色变化回调（宿主据此联动根 StatusBar）。 */
  readonly onPaperThemeChange?: (key: ReaderPaperKey) => void;
  /** 阅读器内部面板（目录 / 外观 / 段落操作 / 批注汇总）开合回调，供返回键优先级状态机使用。 */
  readonly onPanelChange?: (open: boolean) => void;
  /** 划线 / 想法变更后回调（宿主刷新单书主页「划线数」）。 */
  readonly onHighlightsChanged?: () => void;
  /** 共享给书友保存后回调（宿主非阻塞触发一次后台同步）。 */
  readonly onSharedToClubChanged?: () => void;
  /**
   * 当前是否已加入书院且登录有效（T-M5-UX1 / 高频-1）。
   *
   * 宿主应传 `library.hasClubSession`。缺省 `false`：段落面板的「共享给书友」开关置灰不可点，
   * 并提示「加入书院后才能共享」。只有该值为 `true` 且这本书绑定了书包（`session.packId` 非空）
   * 时才允许共享——保证界面显示的共享状态与本地库、实际同步出去的值一致。
   */
  readonly hasClubSession?: boolean;
  /**
   * VAN-243：伴读抽屉「去设置」的宿主承接口。
   *
   * 宿主传空实现/轻提示即可（`VAN-247` 会换成真实设置页，零重构对接）。
   * 缺省时抽屉自己收起并提示。
   */
  readonly onNavigateToSettings?: () => void;
  /**
   * 阅读器被上层覆盖层（设置页 / 新建抽屉）遮住时置 true。
   *
   * 被遮住期间停止前台秒数累计并立即 flush 一次已攒秒数：既不会把「其实没在读」
   * 的时间算进有效阅读，也不会在退出前丢掉最后几秒。
   */
  readonly paused?: boolean;
}

/** 面板种类。 */
type ReaderPanel =
  | 'none'
  | 'toc'
  | 'appearance'
  | 'paragraph'
  | 'chapter_summary'
  | 'ai_companion'
  | 'tts';

/** 听书活跃态判定（播放 / 暂停 / 准备中都属于可恢复的活跃会话）。 */
function isActiveTtsState(state: TtsPlaybackState): boolean {
  return state === 'playing' || state === 'paused' || state === 'loading';
}

/** AI 伴读的选中目标（与段落面板解耦：段落面板关闭后仍可继续问答）。 */
interface CompanionTarget {
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly quote: string;
}

/** 批注汇总面板覆盖范围：仅「更新前的历史批注」或「本章全部批注」。 */
type ChapterNotesScope = 'summary' | 'all';

/** 段落渲染项的稳定结构。 */
interface ParagraphItem {
  readonly id: string;
  readonly index: number;
  readonly text: string;
}

/** 顶栏圆形图标键：48dp 热区 + 36dp 视觉圆；描边宽度恒定。 */
function ReaderIconKey({
  icon,
  label,
  onPress,
  theme,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onPress: () => void;
  readonly theme: ReaderPaperTheme;
}): ReactElement {
  const IconGlyph = icon;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.iconKeyHit, pressed ? styles.pressed : null]}
    >
      <View style={[styles.iconKeyCircle, { borderColor: theme.hairline }]}>
        <IconGlyph size={17} strokeWidth={1.9} color={theme.ink} />
      </View>
    </Pressable>
  );
}

/** 顶栏文字键（目录 / Aa）：48dp 高。 */
function ReaderTextKey({
  label,
  accessibilityLabel,
  active,
  onPress,
  theme,
}: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly active: boolean;
  readonly onPress: () => void;
  readonly theme: ReaderPaperTheme;
}): ReactElement {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: active }}
      style={({ pressed }) => [styles.textKey, pressed ? styles.pressed : null]}
    >
      <SansText
        style={{
          fontSize: 13,
          lineHeight: 17,
          fontWeight: '600',
          color: active ? theme.ink : theme.ink2,
        }}
      >
        {label}
      </SansText>
    </Pressable>
  );
}

function ReaderFontPill({
  label,
  selected = false,
  busy = false,
  theme,
  previewFontStyle,
  onPress,
}: {
  readonly label: string;
  readonly selected?: boolean;
  readonly busy?: boolean;
  readonly theme: ReaderPaperTheme;
  readonly previewFontStyle?: TextStyle;
  readonly onPress: () => void;
}): ReactElement {
  return (
    <Pressable
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, busy, disabled: busy }}
      style={({ pressed }) => [
        styles.bodyFontPill,
        {
          borderColor: selected ? theme.ink : theme.ink2,
          backgroundColor: selected ? theme.ink : theme.paper,
        },
        pressed ? styles.pressed : null,
      ]}
    >
      <SansText
        numberOfLines={1}
        style={[
          { fontSize: 13, lineHeight: 18, color: selected ? theme.paper : theme.ink },
          previewFontStyle,
        ]}
      >
        {label}
      </SansText>
    </Pressable>
  );
}

function ReaderFontControls({
  state,
  theme,
  controller,
  loadedBuiltinFonts,
}: {
  readonly state: ReaderFontsState;
  readonly theme: ReaderPaperTheme;
  readonly controller: ReturnType<typeof createReaderFontsController> | null;
  readonly loadedBuiltinFonts: {
    readonly kai: boolean;
    readonly fangsong: boolean;
  };
}): ReactElement {
  return (
    <View style={styles.bodyFontControls}>
      <View style={styles.bodyFontHeading}>
        <SansText style={{ fontSize: 12.5, lineHeight: 17, color: theme.ink2 }}>
          正文字体
        </SansText>
        {state.pending !== null || state.importing ? (
          <SansText accessibilityLiveRegion="polite" style={{ fontSize: 12.5, color: theme.ink2 }}>
            {state.pending !== null ? '正在加载字体…' : '正在导入字体…'}
          </SansText>
        ) : null}
      </View>
      <View style={styles.bodyFontOptions}>
        {READER_FONT_OPTIONS.map((option) => {
          const previewFontStyle =
            option.id === 'song'
              ? readerBodyFontStyle('song')
              : option.id === 'kai' && loadedBuiltinFonts.kai
                ? readerBodyFontStyle('kai')
                : option.id === 'fangsong' && loadedBuiltinFonts.fangsong
                  ? readerBodyFontStyle('fangsong')
                  : undefined;
          return (
            <ReaderFontPill
              key={option.id}
              label={option.label}
              selected={state.selected === option.id}
              busy={state.pending === option.id}
              theme={theme}
              previewFontStyle={previewFontStyle}
              onPress={() => {
                void controller?.select(option.id);
              }}
            />
          );
        })}
        {state.fonts.map((font) => {
          const id = customReaderFontId(font.id);
          const deleting = state.deleting.includes(font.id);
          return (
            <View key={font.id} style={styles.customFontPair}>
              <ReaderFontPill
                label={font.displayName}
                selected={state.selected === id}
                busy={state.pending === id || deleting}
                theme={theme}
                onPress={() => {
                  void controller?.select(id);
                }}
              />
              <Pressable
                onPress={() => {
                  void controller?.deleteFont(font);
                }}
                disabled={deleting}
                accessibilityRole="button"
                accessibilityLabel={`删除字体 ${font.displayName}`}
                accessibilityState={{ busy: deleting, disabled: deleting }}
                style={({ pressed }) => [styles.deleteBodyFont, pressed ? styles.pressed : null]}
              >
                <X size={16} strokeWidth={1.9} color={theme.ink2} />
              </Pressable>
            </View>
          );
        })}
        <ReaderFontPill
          label="+ 导入字体"
          busy={state.importing}
          theme={theme}
          onPress={() => {
            void controller?.importFont();
          }}
        />
      </View>
    </View>
  );
}

/** 翻页方式三档（VAN-320 阶段 3B）：上下滚动 / 左右滑页 / 仿真翻页。 */
const READER_TURN_MODE_OPTIONS: readonly {
  readonly key: ReaderTurnMode;
  readonly label: string;
}[] = [
  { key: 'scroll', label: '上下滚动' },
  { key: 'slide', label: '左右滑页' },
  { key: 'curl', label: '仿真翻页' },
];

/**
 * 「翻页方式」三档胶囊（VAN-320 阶段 3B）。
 *
 * 位于 `<ReaderFontControls>` 下方（外层由 hairline 分隔）；结构与
 * `ReaderFontPill` 对齐（≥48dp 热区、胶囊圆角、选中反色），绝不放进
 * `ReaderFontControls` 内部（该组件内部被守护测试限定只有 1 个 `Pressable`）。
 */
function ReaderTurnModeControls({
  turnMode,
  theme,
  onChange,
}: {
  readonly turnMode: ReaderTurnMode;
  readonly theme: ReaderPaperTheme;
  readonly onChange: (next: ReaderTurnMode) => void;
}): ReactElement {
  return (
    <View style={styles.bodyFontControls}>
      <View style={styles.bodyFontHeading}>
        <SansText style={{ fontSize: 12.5, lineHeight: 17, color: theme.ink2 }}>
          翻页方式
        </SansText>
      </View>
      <View style={styles.bodyFontOptions}>
        {READER_TURN_MODE_OPTIONS.map((option) => {
          const selected = option.key === turnMode;
          return (
            <Pressable
              key={option.key}
              onPress={() => {
                onChange(option.key);
              }}
              accessibilityRole="button"
              accessibilityLabel={`切换到${option.label}`}
              accessibilityState={{ selected }}
              style={({ pressed }) => [
                styles.bodyFontPill,
                {
                  borderColor: selected ? theme.ink : theme.ink2,
                  backgroundColor: selected ? theme.ink : theme.paper,
                },
                pressed ? styles.pressed : null,
              ]}
            >
              <SansText
                numberOfLines={1}
                style={{ fontSize: 13, lineHeight: 18, color: selected ? theme.paper : theme.ink }}
              >
                {option.label}
              </SansText>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** 段首缩进两档（开启 / 关闭，默认开启）。 */
const READER_FIRST_LINE_INDENT_OPTIONS: readonly {
  readonly value: boolean;
  readonly label: string;
}[] = [
  { value: true, label: '开启' },
  { value: false, label: '关闭' },
];

/**
 * 「排版间距」三档 + 「段首缩进」开关（VAN-436 / M6-TYPO-3）。
 *
 * 位于 `<ReaderFontControls>` 下方（外层由 hairline 分隔）；胶囊复用
 * `styles.bodyFontPill`，选中态只切换 `borderColor` / `backgroundColor`，
 * 绝不动态增删 `borderWidth`，也绝不放进 `ReaderFontControls` 内部
 * （该组件内部被守护测试限定只有 1 个 `Pressable`）。
 */
function ReaderTypographyControls({
  spacingPreset,
  firstLineIndent,
  theme,
  onChangeSpacingPreset,
  onChangeFirstLineIndent,
}: {
  readonly spacingPreset: ReaderSpacingPreset;
  readonly firstLineIndent: boolean;
  readonly theme: ReaderPaperTheme;
  readonly onChangeSpacingPreset: (next: ReaderSpacingPreset) => void;
  readonly onChangeFirstLineIndent: (next: boolean) => void;
}): ReactElement {
  return (
    <View style={styles.bodyFontControls}>
      <View style={styles.bodyFontHeading}>
        <SansText style={{ fontSize: 12.5, lineHeight: 17, color: theme.ink2 }}>
          排版间距
        </SansText>
      </View>
      <View style={styles.bodyFontOptions}>
        {READER_SPACING_PRESETS.map((preset) => {
          const selected = preset === spacingPreset;
          const label = READER_SPACING_CONFIG[preset].label;
          return (
            <Pressable
              key={preset}
              onPress={() => {
                onChangeSpacingPreset(preset);
              }}
              accessibilityRole="button"
              accessibilityLabel={`切换到${label}排版间距`}
              accessibilityState={{ selected }}
              style={({ pressed }) => [
                styles.bodyFontPill,
                {
                  borderColor: selected ? theme.ink : theme.ink2,
                  backgroundColor: selected ? theme.ink : theme.paper,
                },
                pressed ? styles.pressed : null,
              ]}
            >
              <SansText
                numberOfLines={1}
                style={{ fontSize: 13, lineHeight: 18, color: selected ? theme.paper : theme.ink }}
              >
                {label}
              </SansText>
            </Pressable>
          );
        })}
      </View>
      <View style={styles.bodyFontHeading}>
        <SansText style={{ fontSize: 12.5, lineHeight: 17, color: theme.ink2 }}>
          段首缩进
        </SansText>
      </View>
      <View style={styles.bodyFontOptions}>
        {READER_FIRST_LINE_INDENT_OPTIONS.map((option) => {
          const selected = option.value === firstLineIndent;
          return (
            <Pressable
              key={option.label}
              onPress={() => {
                onChangeFirstLineIndent(option.value);
              }}
              accessibilityRole="button"
              accessibilityLabel={`${option.label}段首缩进`}
              accessibilityState={{ selected }}
              style={({ pressed }) => [
                styles.bodyFontPill,
                {
                  borderColor: selected ? theme.ink : theme.ink2,
                  backgroundColor: selected ? theme.ink : theme.paper,
                },
                pressed ? styles.pressed : null,
              ]}
            >
              <SansText
                numberOfLines={1}
                style={{ fontSize: 13, lineHeight: 18, color: selected ? theme.paper : theme.ink }}
              >
                {option.label}
              </SansText>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** 面板通用容器：底部实底纸色 + 顶部大圆角 + hairline。 */
function PanelShell({
  title,
  theme,
  bottomInset,
  scrollable = false,
  children,
}: {
  readonly title: string;
  readonly theme: ReaderPaperTheme;
  readonly bottomInset: number;
  readonly scrollable?: boolean;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <View
      style={[
        styles.panel,
        { backgroundColor: theme.paper, paddingBottom: Math.max(16, bottomInset) },
      ]}
    >
      <View style={[styles.panelHairline, { backgroundColor: theme.hairline }]} />
      <View style={styles.panelHead}>
        <SansText style={{ fontSize: 13, lineHeight: 17, fontWeight: '600', color: theme.ink2 }}>
          {title}
        </SansText>
      </View>
      {scrollable ? <ScrollView style={styles.appearanceScroll}>{children}</ScrollView> : children}
    </View>
  );
}

/**
 * 全屏沉浸式轻阅读器。
 *
 * 所有持久化写入都经 `src/db/reader-store` 的原子服务；本组件只维护
 * 渲染态（当前章 / 可见段 / 像素偏移 / 面板 / 字号纸色）。
 */
export const BookReaderOverlay = forwardRef<BookReaderOverlayHandle, BookReaderOverlayProps>(
  function BookReaderOverlay(
    {
      session,
      request,
      mode = 'reading',
      onClose,
      onPaperThemeChange,
      onPanelChange,
      onHighlightsChanged,
      onSharedToClubChanged,
      hasClubSession = false,
      onNavigateToSettings,
      paused = false,
    },
    ref,
  ) {
    const insets = useSafeAreaInsets();
    const { colors: appColors, isDark: isAppDark } = useTheme();
    const reduceMotion = useEffectiveReducedMotion();
    const chapters = session.chapters;
    const entry = useMemo(
      () => resolveReaderEntry(request, session.progress, chapters),
      [chapters, request, session.progress],
    );
    /**
     * 数组槽位（`0..chapters.length - 1`）：只用于「取当前章 / 上一章 / 下一章 /
     * 目录高亮 / 末章判定」，绝不能当成真实章号落库。
     */
    const initialChapterSlot = entry.slotIndex;
    const initialParagraphIndex = clampParagraphIndex(
      entry.paragraphIndex,
      chapters[initialChapterSlot]?.paragraphCount ?? 0,
    );
    const isPreview = mode === 'evidence_preview';
    /** 查阅模式的目标段落：只在这个段位上画依据标识。 */
    const evidenceParagraphIndex = isPreview ? initialParagraphIndex : null;
    /** 查阅模式目标章的**真实章号**（稀疏章号下绝不能拿数组槽位比对）。 */
    const evidenceChapterIndex = isPreview ? entry.chapterIndex : null;
    const evidenceQuote = request.kind === 'evidence' ? request.evidenceQuote : undefined;
    const evidenceReturnLabel = request.kind === 'evidence' ? request.returnLabel : undefined;
    /** 本机分页字符锚点（续读且章号一致才恢复；哈希不匹配由 mapAnchorToPageIndex 回落 0）。 */
    const restoreLocalAnchor =
      request.kind === 'continue' && entry.chapterIndex === session.progress.resume.chapterIndex;
    const initialLocalCharOffset = restoreLocalAnchor ? session.progress.localCharOffset : 0;
    const initialAnchorContentHash = restoreLocalAnchor ? session.progress.localAnchorContentHash : null;

    /** 当前章节数组槽位（持久化里的真实章号必须经 `resolveChapterSlotIndex` 换算）。 */
    const [chapterSlot, setChapterSlot] = useState(initialChapterSlot);
    const [paragraphIndex, setParagraphIndex] = useState(initialParagraphIndex);
    const [panel, setPanel] = useState<ReaderPanel>('none');
    /** 同步初始化纸色与手动覆盖状态，避免深色模式首帧闪白。 */
    const initialHasManualPaperOverride = session.hasPersistedPaperTheme === true;
    const initialPaperKey = resolveEffectiveReaderPaperTheme({
      savedPaperTheme: session.preferences.paperTheme,
      hasManualPaperOverride: initialHasManualPaperOverride,
      isAppDark,
    });
    const [paperKey, setPaperKey] = useState<ReaderPaperKey>(initialPaperKey);
    const [followAppPaperTheme, setFollowAppPaperTheme] = useState<boolean>(
      !initialHasManualPaperOverride,
    );
    const [fontSize, setFontSize] = useState(() => clampReaderFontSize(session.preferences.fontSize));
    /**
     * 行距档位与首行缩进（VAN-435 / VAN-436）：初始取持久化偏好，Aa 面板可切换并落库。
     */
    const [spacingPreset, setSpacingPreset] = useState<ReaderSpacingPreset>(() =>
      isReaderSpacingPreset(session.preferences.spacingPreset)
        ? session.preferences.spacingPreset
        : DEFAULT_READER_SPACING_PRESET,
    );
    const [firstLineIndent, setFirstLineIndent] = useState<boolean>(
      () => session.preferences.firstLineIndent !== false,
    );
    const spacingMetrics = resolveReaderSpacingMetrics(fontSize, spacingPreset);
    const lineHeight = spacingMetrics.lineHeight;
    const paragraphGap = spacingMetrics.paragraphGap;
    const paragraphGapRef = useRef(paragraphGap);
    paragraphGapRef.current = paragraphGap;
    const [bodyFonts, setBodyFonts] = useState(INITIAL_READER_FONTS);
    /**
     * 翻页方式偏好（VAN-320 阶段 3B）：初始取持久化偏好（scroll / slide / curl）；
     * 查阅模式（`isPreview`）永远强制走只读 `scroll`（见 `effectiveTurnMode`）。
     */
    const [turnMode, setTurnMode] = useState<ReaderTurnMode>(
      () => session.preferences.turnMode,
    );
    const turnModeRef = useRef<ReaderTurnMode>(session.preferences.turnMode);
    useEffect(() => {
      turnModeRef.current = turnMode;
    }, [turnMode]);
    /**
     * 实际生效的翻页方式：查阅模式永远是 scroll（不渲染分页视图、不写进度、
     * 不修改 turnMode 偏好），正常阅读按偏好（slide / curl 均属分页）。
     */
    const effectiveTurnMode: ReaderTurnMode = isPreview ? 'scroll' : turnMode;
    /**
     * 分页导航锚点（VAN-320 阶段 3A）：`PagedReaderView` 经 `mapAnchorToPageIndex`
     * 精准落页。token 递增表示一次显式重定位（切章 / 模式切换 / 排版重映射）。
     */
    const [pagedNavigation, setPagedNavigation] = useState<PagedReaderNavigation>(() => ({
      token: 0,
      chapterSlot: initialChapterSlot,
      paragraphIndex: initialParagraphIndex,
      localCharOffset: initialLocalCharOffset,
      anchorContentHash: initialAnchorContentHash,
    }));
    const navigationTokenRef = useRef(0);
    /** 分页模式最近一次上报的页首切片快照（切字号 / 切字体 / 切回滚动时冻结锚点）。 */
    const pagedPageInfoRef = useRef<PagedReaderPageInfo | null>(null);
    /** 离线听书（VAN-430 / VAN-431）：非查阅模式下全部状态与引用。 */
    const [ttsState, setTtsState] = useState<TtsPlaybackState>('idle');
    const [ttsVoiceId, setTtsVoiceId] = useState<TtsVoiceId>('suqing');
    const [ttsSpeed, setTtsSpeed] = useState<TtsSpeed>(1.0);
    const [ttsSleepTimer, setTtsSleepTimerState] = useState<TtsSleepTimerPreset>('off');
    const [ttsSleepRemainingMs, setTtsSleepRemainingMs] = useState<number | null>(null);
    const [ttsHighlight, setTtsHighlight] = useState<TtsActiveHighlight | null>(null);
    const [ttsMiniBarVisible, setTtsMiniBarVisible] = useState(false);
    const [ttsFollowVisible, setTtsFollowVisible] = useState(false);
    /** 当前朗读会话的真实章号（用于面板展示真实在播章名与同章高亮守卫）。 */
    const [ttsSessionChapterIndex, setTtsSessionChapterIndex] = useState<number | null>(null);
    /** 用户主动切到别的章（脱离跟随）的 UI 镜像。 */
    const [ttsManualDetached, setTtsManualDetached] = useState(false);
    const [ttsVoiceStatuses, setTtsVoiceStatuses] = useState<readonly TtsVoiceStatus[]>([]);
    const [ttsDownloads, setTtsDownloads] = useState<
      Readonly<Record<TtsVoiceId, TtsVoiceDownloadState>>
    >(EMPTY_TTS_DOWNLOADS);
    const ttsStateRef = useRef<TtsPlaybackState>('idle');
    const ttsVoiceIdRef = useRef<TtsVoiceId>('suqing');
    const ttsSpeedRef = useRef<TtsSpeed>(1.0);
    const ttsSleepTimerRef = useRef<TtsSleepTimerPreset>('off');
    const ttsSleepDeadlineMsRef = useRef(0);
    const ttsHighlightRef = useRef<TtsActiveHighlight | null>(null);
    const ttsMiniBarVisibleRef = useRef(false);
    const ttsBookIdRef = useRef<string | null>(null);
    const ttsVoiceStatusesRef = useRef<readonly TtsVoiceStatus[]>([]);
    const ttsLastSaveKeyRef = useRef('');
    /** 原生播放状态事件序号：用于区分启动失败期间是否已收到有效状态事件。 */
    const ttsStateEventSeqRef = useRef(0);
    const ttsLastPagedNavKeyRef = useRef('');
    const ttsLastScrollParagraphRef = useRef<number | null>(null);
    const ttsMountLoadedRef = useRef(false);
    /** 原生会话代际（来自快照/状态事件）：丢弃落后于当前会话的过期进度事件。 */
    const ttsActiveSessionIdRef = useRef<number | null>(null);
    /** 用户主动切到别的章时置位：朗读进度不得把阅读器拉回旧章或覆写进度。 */
    const ttsManualChapterDetachedRef = useRef(false);
    /** 当前朗读会话所在的真实章号（用于判断手动切章是否切回朗读章）。 */
    const ttsSessionChapterIndexRef = useRef<number | null>(null);
    const scrollFollowRef = useRef<TtsScrollFollowState>(resumeTtsScrollFollow());
    const scrollFollowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** 语速 / 定时切换操作序号：只提交最新一次原生确认结果。 */
    const ttsSpeedOpSeqRef = useRef(0);
    const ttsSleepOpSeqRef = useRef(0);
    /** 切听（非续播）启动操作序号：只允许最新一次启动提交解除脱离。 */
    const ttsStartOpSeqRef = useRef(0);
    /** 主动切听在途时被替换的旧会话号（null 表示无切听在途）。 */
    const ttsSwitchingFromSessionRef = useRef<number | null>(null);
    /** 切听在途待确认的新章号：确认新会话到达后才正式解除脱离。 */
    const ttsPendingAttachChapterRef = useRef<number | null>(null);
    /** 滚动定位 / 切章跳转操作序号：取消过期的 rAF 跳转回调。 */
    const ttsJumpOpSeqRef = useRef(0);
    /** 原生错误事件序号：错误回调已给出具体原因时不再弹通用启动失败提示。 */
    const ttsErrorEventSeqRef = useRef(0);
    /** 正在下载中的音色（同步防重入，不依赖异步 state）。 */
    const ttsDownloadingVoicesRef = useRef<Set<TtsVoiceId>>(new Set());
    /**
     * 手动切章 / 从头重读时同步 TTS 脱离态与跟随意图（经 ref 调用，
     * 避免改动 `goToChapter` 既有依赖数组）。
     */
    const syncTtsChapterDetachRef = useRef<(targetChapterIndex: number) => void>(() => {});
    /**
     * 滚动模式段落布局指标（R03 长段重映射）：`renderParagraph` 根节点 `onLayout`
     * 记录每段相对内容区的 y 与高度，供滚动 → 分页时把超长跨屏段按可视比例换算
     * 字符偏移，绝不让长段切分页后跳回段首。
     */
    const paragraphMetricsRef = useRef<Map<number, { y: number; height: number }>>(new Map());
    /** 滚动模式章节头位置/高度（用于按累计段落高度换算长段在内容区里的真实 top）。 */
    const headerLayoutRef = useRef<{ y: number; height: number }>({ y: 0, height: 0 });
    useEffect(() => {
      paragraphMetricsRef.current.clear();
      headerLayoutRef.current = { y: 0, height: 0 };
    }, [chapterSlot, session.bookId]);
    /** 分页顶栏浮层显隐（VAN-320 阶段 3B）：分页模式初始隐藏，轻点中间 40% 切换。 */
    const [topBarVisible, setTopBarVisible] = useState(false);
    const bodyFontController = useRef<ReturnType<typeof createReaderFontsController> | null>(null);
    const initialBodyFont = session.preferences.fontFamily;
    useEffect(() => {
      const driver = getMobileDatabase();
      setBodyFonts(INITIAL_READER_FONTS);
      if (driver === null) return;
      const controller = createReaderFontsController({
        driver,
        initialFamily: initialBodyFont,
        onChange: setBodyFonts,
        notify: (message) => showPillToast({ message, kind: 'poke' }),
      });
      bodyFontController.current = controller;
      return () => {
        controller.dispose();
        bodyFontController.current = null;
      };
    }, [session.bookId, initialBodyFont]);
    const selectedBodyFont = bodyFonts.selected;
    const [confirmReset, setConfirmReset] = useState(false);
    const [departingPaper, setDepartingPaper] = useState<ReaderPaperTheme | null>(null);
    /** 当前是否处于前台；只有前台才累计有效阅读秒数（'unknown' / 'inactive' 不阻塞启动）。 */
    const [appActive, setAppActive] = useState(() => AppState.currentState !== 'background');
    /**
     * 翻页阅读器首次操作指引四态（M04）：
     * unknown 不渲染；pending 正文被遮挡（面板 / 设置页 / 后台）不渲染、不计时、不写标记；
     * visible 展示并计时；hidden 已看过 / 已消退。
     */
    const [pagedGuideState, setPagedGuideState] = useState<PagedGuideState>('unknown');
    const pagedGuideStateRef = useRef<PagedGuideState>('unknown');
    const pagedGuideDismissedRef = useRef(false);
    const pagedGuideRemainingRef = useRef(PAGED_GUIDE_DURATION_MS);
    /** 分页视口是否已有可见排版快照；「正在排版…」期间为 false（不展示不计时）。 */
    const [pagedViewportReady, setPagedViewportReady] = useState(false);
    const pagedViewportReadyRef = useRef(false);
    pagedViewportReadyRef.current = pagedViewportReady;
    /** 读取最新遮挡状态用的镜像 refs（已看标记 effect 内不强依赖遮挡变化重查库）。 */
    const panelRef = useRef(panel);
    panelRef.current = panel;
    const pausedRef = useRef(paused);
    pausedRef.current = paused;
    const appActiveRef = useRef(appActive);
    appActiveRef.current = appActive;
    /** 当前正文是否无遮挡可见（pending → visible 的唯一条件；排版未就绪视同不可见）。 */
    const canShowPagedGuideNow = canShowPagedGuide({
      isPreview,
      isPaged: isPagedTurnMode(effectiveTurnMode),
      panelOpen: panel !== 'none',
      paused,
      appActive,
      pagedReady: pagedViewportReady,
    });
    /** Aa 面板内置楷体 / 仿宋原生加载就绪态（用于按钮字体真预览）。 */
    const [loadedBuiltinFonts, setLoadedBuiltinFonts] = useState<{
      readonly kai: boolean;
      readonly fangsong: boolean;
    }>(() => ({
      kai: isBundledReaderFontLoaded('kai'),
      fangsong: isBundledReaderFontLoaded('fangsong'),
    }));

    const updatePagedGuideState = useCallback((next: PagedGuideState): void => {
      pagedGuideStateRef.current = next;
      setPagedGuideState(next);
    }, []);

    /**
     * 立即收起翻页指引并写入已看标记（仅当指引正处于可见态才生效）。
     * M04：pending / unknown / hidden 绝不写已看标记。
     */
    const dismissPagedGuide = useCallback((): void => {
      const transition = resolvePagedGuideDismiss(pagedGuideStateRef.current);
      if (!transition.markSeen) {
        return;
      }
      pagedGuideDismissedRef.current = true;
      updatePagedGuideState(transition.state);
      const driver = getMobileDatabase();
      if (driver !== null) {
        void markReaderPagedGuideSeen(driver).catch(() => {
          // 标记写入失败不打断阅读。
        });
      }
    }, [updatePagedGuideState]);

    // 仅分页且非查阅模式检查首次指引：未看过才展示；老用户已看过绝不首帧闪现。
    useEffect(() => {
      if (isPreview || !isPagedTurnMode(effectiveTurnMode)) {
        updatePagedGuideState('hidden');
        return undefined;
      }
      const driver = getMobileDatabase();
      if (driver === null) {
        updatePagedGuideState('hidden');
        return undefined;
      }
      let cancelled = false;
      void getReaderPagedGuideSeen(driver)
        .then((seen) => {
          if (cancelled) {
            return;
          }
          const canShow = canShowPagedGuide({
            isPreview: false,
            isPaged: true,
            panelOpen: panelRef.current !== 'none',
            paused: pausedRef.current,
            appActive: appActiveRef.current,
            pagedReady: pagedViewportReadyRef.current,
          });
          const next = resolvePagedGuideAfterSeenCheck({
            seen,
            dismissed: pagedGuideDismissedRef.current,
            canShow,
          });
          if (next === 'visible') {
            pagedGuideRemainingRef.current = PAGED_GUIDE_DURATION_MS;
          }
          updatePagedGuideState(next);
        })
        .catch(() => {
          if (!cancelled) {
            updatePagedGuideState('hidden');
          }
        });
      return () => {
        cancelled = true;
      };
    }, [effectiveTurnMode, isPreview, session.bookId, updatePagedGuideState]);

    // M04：pending 在正文重新完全可见时转 visible 并重置 3.5s 计时（遮挡期间不计时不写标记）。
    useEffect(() => {
      if (pagedGuideState !== 'pending' || !canShowPagedGuideNow) {
        return;
      }
      const next = resolvePagedGuideVisibility({
        state: pagedGuideState,
        canShow: canShowPagedGuideNow,
      });
      if (next === 'visible') {
        pagedGuideRemainingRef.current = PAGED_GUIDE_DURATION_MS;
        updatePagedGuideState(next);
      }
    }, [canShowPagedGuideNow, pagedGuideState, updatePagedGuideState]);

    // 3.5 秒自动消退；被设置页 / 新建抽屉遮住、切后台或排版未就绪时暂停计时，恢复后接着走剩余时长。
    useEffect(() => {
      if (pagedGuideState !== 'visible' || paused || !appActive || !pagedViewportReady) {
        return undefined;
      }
      const remainingAtStart = pagedGuideRemainingRef.current;
      const startedAt = Date.now();
      const timer = setTimeout(() => {
        pagedGuideRemainingRef.current = 0;
        dismissPagedGuide();
      }, remainingAtStart);
      return () => {
        clearTimeout(timer);
        const elapsed = Date.now() - startedAt;
        pagedGuideRemainingRef.current = Math.max(0, remainingAtStart - elapsed);
      };
    }, [appActive, dismissPagedGuide, pagedGuideState, paused, pagedViewportReady]);

    // Aa 面板打开后串行预载内置楷体 / 仿宋，供字体按钮真预览；关面板或卸载时取消。
    useEffect(() => {
      if (panel !== 'appearance') {
        return undefined;
      }
      let cancelled = false;
      const task = InteractionManager.runAfterInteractions(() => {
        void (async () => {
          for (const id of ['kai', 'fangsong'] as const) {
            if (cancelled) {
              return;
            }
            if (isBundledReaderFontLoaded(id)) {
              setLoadedBuiltinFonts((previous) =>
                previous[id] ? previous : { ...previous, [id]: true },
              );
              continue;
            }
            try {
              await preloadBundledReaderFont(id);
              if (!cancelled) {
                setLoadedBuiltinFonts((previous) =>
                  previous[id] ? previous : { ...previous, [id]: true },
                );
              }
            } catch {
              // 预览字体预载失败静默，不影响切字体与阅读。
            }
          }
        })();
      });
      return () => {
        cancelled = true;
        task.cancel();
      };
    }, [panel]);
    /** 本章划线分桶（精确挂载 / 历史批注汇总）。 */
    const [chapterNotes, setChapterNotes] = useState<ChapterHighlightsResult | null>(null);
    /**
     * 本章批注首读三态（M3.5-D / C-M05）：loading / ready / error。
     *
     * 读取失败绝不能表现为永久「正在保存…」：busy 只锁 loading，error 态给用户
     * 自动重试与温和提示，绝不盲写清空旧笔记。`chapterNotes` 仍保持 null 防止误写。
     */
    const [chapterNotesStatus, setChapterNotesStatus] = useState<'loading' | 'ready' | 'error'>(
      'loading',
    );
    /** 段落操作面板当前目标（null 表示面板未打开）。 */
    const [paragraphTarget, setParagraphTarget] = useState<ReaderParagraphTarget | null>(null);
    /**
     * 段落面板想法输入框草稿（T-M5-UX1-FIX-A）。
     *
     * 草稿由阅读器（本组件）持有，而不是放在 `ParagraphActionsPanel` 的局部 state 里：
     * 切换共享会触发「写库 → 重载本章批注 → 刷新 paragraphTarget → 面板按 key 重建」，
     * 面板重建不再把输入框里还没保存的想法清空；保存时再与共享位一起落库。
     */
    const [noteDraft, setNoteDraft] = useState<NoteDraftState>(() => initialNoteDraftState(''));
    /** 当前目标段落已落库的「我的想法」（未编辑时的回填源）。 */
    const paragraphSavedNote =
      paragraphTarget?.highlight?.notes.find((note) => note.source === 'user')?.body ?? '';

    // 换章 / 换段：重置编辑标记并用当前目标的已落库想法重新初始化输入框。
    useEffect(() => {
      setNoteDraft((previous) => resetNoteDraftForTarget(previous, paragraphSavedNote));
    }, [paragraphTarget?.chapterIndex, paragraphTarget?.paragraphIndex]);

    // 同段落已落库想法异步到货（首屏读取 / 共享开关触发的重载）：用户没动过才自动补填，
    // 用户亲手写过（edited）绝不覆盖——切共享绝不丢未保存的想法。
    useEffect(() => {
      setNoteDraft((previous) => syncNoteDraftFromUserNote(previous, paragraphSavedNote));
    }, [paragraphSavedNote]);

    /** 用户手写想法：写进阅读器级草稿（面板重建也不丢）。 */
    const handleNoteChange = useCallback((next: string) => {
      setNoteDraft((previous) => applyNoteDraftEdit(previous, next));
    }, []);
    /** 批注面板范围（汇总 / 全部）。 */
    const [notesScope, setNotesScope] = useState<ChapterNotesScope>('summary');
    /** 划线写入 / 删除进行中（防止重复点按双写）。 */
    const [highlightBusy, setHighlightBusy] = useState(false);
    /** 只看「更新前的历史批注」提示卡是否已手动收起。 */
    const [summaryHintDismissed, setSummaryHintDismissed] = useState(false);
    /** 亲友共享划线（仅同书院可见；离线读缓存、在线刷新）。 */
    const [peerHighlights, setPeerHighlights] = useState<readonly ClubPeerHighlight[]>([]);
    const [selfMemberId, setSelfMemberId] = useState<string | null>(null);
    /** AI 伴读目标（段落面板点「问 AI 伴读」后接管，独立于段落面板状态）。 */
    const [companionTarget, setCompanionTarget] = useState<CompanionTarget | null>(null);
    /** 是否已配置 AI Key（`null` = 正在异步读取）。 */
    const [companionHasApiKey, setCompanionHasApiKey] = useState<boolean | null>(null);
    /** 最近一次伴读结果（收起再开不丢）。 */
    const [companionOutcome, setCompanionOutcome] = useState<AiCompanionOutcome | null>(null);
    /** 最近一次提问文本。 */
    const [companionQuestion, setCompanionQuestion] = useState('');
    /** 是否有在飞请求。 */
    const [companionAsking, setCompanionAsking] = useState(false);
    /** 伴读结果是否已收藏为本章想法。 */
    const [companionSaved, setCompanionSaved] = useState(false);

    const companionAbortRef = useRef<AbortController | null>(null);
    const companionRequestIdRef = useRef(0);
    /** 卸载兜底：组件卸载时取消在飞请求，避免 setState after unmount。 */
    useEffect(() => {
      return () => {
        companionAbortRef.current?.abort();
        companionAbortRef.current = null;
      };
    }, []);

    const paperTheme = readerPaperThemes[paperKey];
    const chapter = chapters[chapterSlot];
    const isLastChapter = chapterSlot >= chapters.length - 1;

    const listRef = useRef<FlatList<ParagraphItem>>(null);
    const chapterSlotRef = useRef(chapterSlot);
    const paragraphIndexRef = useRef(paragraphIndex);
    const offsetRef = useRef(entry.restoreScrollOffset);
    const restoreTargetRef = useRef(entry.restoreScrollOffset);
    // 有像素偏移，或续读落在章中段（需要按段落回锚）时，才需要首帧恢复。
    const restoredRef = useRef(entry.restoreScrollOffset <= 0 && entry.paragraphIndex <= 0);
    /** 是否已滚动到全书底部（末章末尾）：决定 100% 完读的落库口径。 */
    const reachedEndRef = useRef(false);
    /**
     * 本机字符锚点（VAN-320 阶段 3A）：续读时恢复上次分页字符锚点；
     * 滚动段落切换时重置为段首 0，分页模式由 `onPageChanged` 同步页首切片。
     */
    const localCharOffsetRef = useRef(initialLocalCharOffset);
    const localAnchorContentHashRef = useRef<string | null>(initialAnchorContentHash);
    /** 正文列表可视高度（用于判断「整章完全可见」的极短书）。 */
    const listHeightRef = useRef(0);
    /** 正文内容高度（`onContentSizeChange` 记录；首帧恢复必须同时具备视口与内容高度）。 */
    const contentHeightRef = useRef(0);
    /** 长章节续读防抢跑状态机（UX-12）。 */
    const restoreControllerRef = useRef<ScrollRestoreController | null>(null);
    const clearScrollRestore = useCallback((): void => {
      restoreControllerRef.current?.cancel();
      restoreControllerRef.current = null;
    }, []);
    /** 首帧恢复保护窗口：期间不采信「比续读更靠前」的可视项，避免把落点写回首段。 */
    const restoreGuardUntilRef = useRef(Date.now() + 800);
    const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const progressQueueRef = useRef<Promise<void>>(Promise.resolve());
    const closedRef = useRef(false);
    const mountedRef = useRef(true);
    /**
     * 前台有效阅读秒数状态（M-11）。
     *
     * - `pendingByDate` 按设备本地日历日分桶：熬夜跨过 00:00 后昨天的残余秒数仍
     *   记在昨天，绝不错记到今天；
     * - `known` / `rewarded` 永远描述 `activeDate` 这一天的累计与领奖状态；
     * - `flushPromise` 单飞：同一时刻最多一轮排空在飞，后续调用在轮末继续排空。
     */
    const secondsRef = useRef<{
      pendingByDate: Map<string, number>;
      activeDate: string;
      known: number;
      rewarded: boolean;
      flushPromise: Promise<void> | null;
    }>({
      pendingByDate: new Map<string, number>(),
      activeDate: formatDeviceLocalDate(),
      known: 0,
      rewarded: false,
      flushPromise: null,
    });
    /** 卸载兜底 flush 用的稳定引用（卸载清理里不能依赖 useCallback 的最新绑定）。 */
    const flushSecondsRef = useRef<() => Promise<void>>(async () => {});
    const flushTtsListeningSecondsRef = useRef<(forceForCurrentBook?: boolean) => Promise<void>>(
      async () => {},
    );
    const paperKeyRef = useRef(initialPaperKey);
    /** 当前阅读器会话是否已由用户在 Aa 面板手动选择过纸色（手动锁定后不被全局深色覆盖）。 */
    const hasManualPaperOverrideRef = useRef(initialHasManualPaperOverride);
    /** 跟随外观偏好写入失败时保留重试标记，避免下次点击被早退短路。 */
    const followAppPersistPendingRef = useRef(false);
    const autoAppliedNightRef = useRef(
      !initialHasManualPaperOverride && isAppDark && initialPaperKey === 'night',
    );
    const prevAppDarkRef = useRef(isAppDark);
    const modeRef = useRef(mode);
    /** 打开时的轮次快照：reset 成功后立即递增，任何残余写入都会被服务层拒绝。 */
    const epochRef = useRef(session.progress.resetEpoch);
    /** 当前章节的只读快照（供滚动回调判断末段，避免闭包陈旧）。 */
    const chapterRef = useRef<{
      readonly paragraphCount: number;
      readonly isLast: boolean;
    }>({
      paragraphCount: chapters[chapterSlot]?.paragraphCount ?? 0,
      isLast: chapterSlot >= chapters.length - 1,
    });
    useEffect(() => {
      chapterRef.current = {
        paragraphCount: chapters[chapterSlot]?.paragraphCount ?? 0,
        isLast: chapterSlot >= chapters.length - 1,
      };
      // 换章后「已到全书末尾」必须重新判定（只有末章才可能为真）。
      reachedEndRef.current = false;
    }, [chapterSlot, chapters]);

    useEffect(() => {
      chapterSlotRef.current = chapterSlot;
    }, [chapterSlot]);
    useEffect(() => {
      paragraphIndexRef.current = paragraphIndex;
    }, [paragraphIndex]);
    useEffect(() => {
      paperKeyRef.current = paperKey;
    }, [paperKey]);
    useEffect(() => {
      modeRef.current = mode;
    }, [mode]);

    /* ---------------- 本章划线分桶（零全文搜索，只走 book_id + chapter_index） ---------------- */
    const highlightReloadTokenRef = useRef(0);
    const chapterNotesStatusRef = useRef<'loading' | 'ready' | 'error'>('loading');
    const applyChapterNotesStatus = useCallback((
      next: 'loading' | 'ready' | 'error',
    ): void => {
      chapterNotesStatusRef.current = next;
      if (mountedRef.current) {
        setChapterNotesStatus(next);
      }
    }, []);
    const reloadChapterNotes = useCallback(async (): Promise<void> => {
      // 只读查阅只呈现原书依据，不加载（也绝不改动）个人划线。
      if (modeRef.current === 'evidence_preview') {
        return;
      }
      const driver = getMobileDatabase();
      if (driver === null) {
        return;
      }
      // 落库查询一律用当前章节的真实章号（稀疏章号下绝不能拿数组槽位当章号）。
      const slotChapter = chapters[chapterSlotRef.current];
      if (slotChapter === undefined) {
        return;
      }
      const token = highlightReloadTokenRef.current + 1;
      highlightReloadTokenRef.current = token;
      // 首读尚未完成（loading / error）时重试先回到 loading，避免面板停留在旧错误态。
      if (chapterNotesStatusRef.current !== 'ready') {
        applyChapterNotesStatus('loading');
      }
      try {
        const result = await listChapterHighlights(driver, {
          bookId: session.bookId,
          chapterIndex: slotChapter.chapterIndex,
        });
        if (!mountedRef.current || token !== highlightReloadTokenRef.current) {
          return;
        }
        setChapterNotes(result);
        applyChapterNotesStatus('ready');
        // 面板打开期间刷新：按 id 或段位重新对齐划线快照，首次收藏后按钮立刻变「已收藏」。
        // M3.5-C / R-B03：纯函数只从 `anchored`（精确挂载）匹配 —— 改版后脱落进
        // 历史批注汇总（summary）的旧划线绝不挂回当前正文段落。
        setParagraphTarget((previous) =>
          previous === null ? null : reconcileParagraphTargetAfterReload(previous, result),
        );
      } catch {
        // M3.5-D / C-M05：读取失败进入 error 态（自动可重试，绝不永久卡死面板）。
        if (token === highlightReloadTokenRef.current) {
          applyChapterNotesStatus('error');
        }
      }
    }, [applyChapterNotesStatus, chapters, session.bookId]);

    /**
     * 读取亲友共享划线（VAN-254）：只按 packId 拉取，离线读缓存；
     * 绝不全文搜索，版本隔离分桶交给纯函数 `bucketPeerChapterHighlights`。
     */
    const peerReloadTokenRef = useRef(0);
    const reloadPeerHighlights = useCallback(async (): Promise<void> => {
      if (modeRef.current === 'evidence_preview') {
        return;
      }
      if (session.packId === null) {
        if (mountedRef.current) {
          setPeerHighlights([]);
        }
        return;
      }
      const driver = getMobileDatabase();
      if (driver === null) {
        return;
      }
      const token = peerReloadTokenRef.current + 1;
      peerReloadTokenRef.current = token;
      try {
        const result = await fetchBookPeerHighlights(driver, expoSecureSecretStore, session.packId);
        if (!mountedRef.current || token !== peerReloadTokenRef.current) {
          return;
        }
        if (result.ok) {
          setPeerHighlights(result.data.highlights);
          return;
        }
        setPeerHighlights([]);
      } catch {
        // 亲友划线读取失败静默降级，不影响本地阅读与个人批注。
      }
    }, [session.packId]);

    useEffect(() => {
      let cancelled = false;
      const driver = getMobileDatabase();
      if (driver === null) {
        return undefined;
      }
      void readClubMemberProfile(driver)
        .then((profile) => {
          if (!cancelled) {
            setSelfMemberId(profile?.memberId ?? null);
          }
        })
        .catch(() => {
          // 忽略。
        });
      return () => {
        cancelled = true;
      };
    }, []);

    useEffect(() => {
      void reloadPeerHighlights();
    }, [chapterSlot, reloadPeerHighlights]);

    useEffect(() => {
      setChapterNotes(null);
      applyChapterNotesStatus('loading');
      setSummaryHintDismissed(false);
      setParagraphTarget(null);
      void reloadChapterNotes();
    }, [applyChapterNotesStatus, chapterSlot, reloadChapterNotes]);

    /** 按段落下标建索引：精确挂载划线（同段多条时取最早一条，其余进汇总）。 */
    const anchoredByParagraph = useMemo(() => {
      const map = new Map<number, ChapterHighlightRecord>();
      for (const record of chapterNotes?.anchored ?? []) {
        if (!map.has(record.paragraphIndex)) {
          map.set(record.paragraphIndex, record);
        }
      }
      return map;
    }, [chapterNotes]);

    /** 汇总面板要展示的记录：仅历史批注 / 本章全部。 */
    const notesPanelRecords = useMemo<readonly ChapterHighlightRecord[]>(() => {
      if (chapterNotes === null) {
        return [];
      }
      if (notesScope === 'summary') {
        return chapterNotes.summary;
      }
      return [...chapterNotes.anchored, ...chapterNotes.summary];
    }, [chapterNotes, notesScope]);

    /** 亲友同章批注版本隔离分桶（同版精确落段 + 异版进汇总，零全文搜索）。 */
    const peerBuckets = useMemo(() => {
      const chapterMeta = chapterNotes?.chapter ?? null;
      if (chapterMeta === null) {
        return {
          anchoredByParagraph: new Map<number, readonly ClubPeerHighlight[]>(),
          summary: [] as readonly ClubPeerHighlight[],
        };
      }
      return bucketPeerChapterHighlights({
        selfMemberId: selfMemberId ?? '',
        packId: session.packId,
        packVersion: session.packVersion,
        chapterIndex: chapter?.chapterIndex ?? 0,
        chapterContentHash: chapterMeta.contentHash,
        paragraphCount: chapterMeta.paragraphCount,
        items: peerHighlights,
      });
    }, [
      chapter?.chapterIndex,
      chapterNotes?.chapter,
      peerHighlights,
      selfMemberId,
      session.packId,
      session.packVersion,
    ]);

    /**
     * 分页批注角标需要的段落索引集合：个人精确挂载划线 + 亲友同版共享划线。
     * 两者任一存在即可在分页切片旁显示独立批注入口。
     */
    const annotatedParagraphSet = useMemo(() => {
      const set = new Set<number>(anchoredByParagraph.keys());
      for (const paragraphIndex of peerBuckets.anchoredByParagraph.keys()) {
        set.add(paragraphIndex);
      }
      return set;
    }, [anchoredByParagraph, peerBuckets]);

    /** 汇总面板的亲友异版 / 哈希变更批注项。 */
    const notesPanelPeerRecords = useMemo<readonly ReaderPeerNoteItem[]>(
      () =>
        peerBuckets.summary.map((item) => ({
          highlightId: item.highlightId,
          displayName: item.displayName,
          paragraphIndex: item.paragraphIndex,
          quote: item.quote,
          userNote: item.userNote,
        })),
      [peerBuckets],
    );

    /* ---------------- 面板开合（段落 / 批注面板同属一个状态机） ---------------- */
    const updatePanel = useCallback(
      (next: ReaderPanel) => {
        if (next !== 'none') {
          dismissPagedGuide();
        }
        setPanel(next);
        setConfirmReset(false);
        onPanelChange?.(next !== 'none');
      },
      [dismissPagedGuide, onPanelChange],
    );

    const togglePanel = useCallback(
      (next: Exclude<ReaderPanel, 'none'>) => {
        updatePanel(panel === next ? 'none' : next);
      },
      [panel, updatePanel],
    );

    /** 本章批注总数（顶栏 / 章节眉题入口用）。 */
    const chapterNoteCount = (chapterNotes?.anchored.length ?? 0) + (chapterNotes?.summary.length ?? 0);

    /** 本章批注尚未 ready 时：自动触发一次重读并温和提示，绝不盲写。 */
    const guardChapterNotesNotReady = useCallback((): boolean => {
      if (chapterNotesStatusRef.current === 'ready') {
        return false;
      }
      void reloadChapterNotes();
      showPillToast({
        message: '本章批注正在重新加载，稍后再点一次就好',
        kind: 'poke',
      });
      return true;
    }, [reloadChapterNotes]);

    /* ---------------- 段落划线操作（全部经原子服务层） ---------------- */
    /**
     * 这本书现在能不能共享给书友：已加入书院 + 绑定了书包。
     * 与 `share-state` 的纯函数共用同一口径，段落面板的置灰状态和落库守卫都从这里取。
     */
    const shareAvailability = useMemo(
      () => resolveShareAvailability({ hasClubSession, packId: session.packId }),
      [hasClubSession, session.packId],
    );

    const applyHighlight = useCallback(
      async (input: {
        readonly isFavorite: boolean;
        readonly sharedToClub: boolean;
        /** `undefined` = 完全不触碰批注槽位（收藏 / 共享切换走这条）。 */
        readonly note?: string | null;
      }): Promise<boolean> => {
        const target = paragraphTarget;
        // `chapterNotes === null` = 本章划线仍在首屏异步读取，此时 UI 快照可能缺旧记；
        // 任何写库都会把「空串」当成清空，必须等首屏读完再允许落库。
        if (target === null || highlightBusy || isPreview) {
          return false;
        }
        // M3.5-D / C-M05：首读失败（error）时自动重试并温和提示，绝不永久卡死。
        if (guardChapterNotesNotReady()) {
          return false;
        }
        const driver = getMobileDatabase();
        if (driver === null) {
          showPillToast({ message: '本地书房还没准备好，稍后再试一次', kind: 'poke' });
          return false;
        }
        setHighlightBusy(true);
        try {
          const saved = await upsertParagraphHighlight(driver, {
            bookId: session.bookId,
            chapterIndex: target.chapterIndex,
            paragraphIndex: target.paragraphIndex,
            quote: target.quote,
            ...(input.note === undefined ? {} : { note: input.note }),
            isFavorite: input.isFavorite,
            sharedToClub: input.sharedToClub,
            highlightId: target.highlight?.id,
            localDate: formatDeviceLocalDate(),
            nowMs: Date.now(),
          });
          await reloadChapterNotes();
          // 以**实际落库值**为准：纯本地书会被数据层强制归零，绝不能因为
          // 调用方传了 true 就去触发一次「共享成功」的后台同步（高频-1）。
          if (input.sharedToClub === true && saved.sharedToClub) {
            onSharedToClubChanged?.();
            void reloadPeerHighlights();
          }
          onHighlightsChanged?.();
          return true;
        } catch {
          showPillToast({ message: '这条划线没存进去，再点一次就好', kind: 'poke' });
          return false;
        } finally {
          if (mountedRef.current) {
            setHighlightBusy(false);
          }
        }
      },
      [
        chapterNotes,
        guardChapterNotesNotReady,
        highlightBusy,
        isPreview,
        onHighlightsChanged,
        onSharedToClubChanged,
        paragraphTarget,
        reloadChapterNotes,
        reloadPeerHighlights,
        session.bookId,
      ],
    );

    /** 收藏金句：未划线时立即原子创建 `isFavorite = 1`，已有则只翻收藏位。 */
    const handleToggleFavorite = useCallback(() => {
      const target = paragraphTarget;
      if (target === null || highlightBusy || isPreview) {
        return;
      }
      if (guardChapterNotesNotReady()) {
        return;
      }
      const nextFavorite = !(target.highlight?.isFavorite ?? false);
      // 已有划线：只切收藏位，绝不触碰任何批注槽位（B-02 / B-03）。
      if (target.highlight !== null) {
        const driver = getMobileDatabase();
        if (driver === null) {
          showPillToast({ message: '本地书房还没准备好，稍后再试一次', kind: 'poke' });
          return;
        }
        // 与共享 / 保存想法共用同一把忙锁：连点「收藏 → 共享」不会各自拿旧快照互相覆盖。
        setHighlightBusy(true);
        void setHighlightFavorite(driver, {
          highlightId: target.highlight.id,
          isFavorite: nextFavorite,
          localDate: formatDeviceLocalDate(),
          nowMs: Date.now(),
        })
          .then(async () => {
            await reloadChapterNotes();
            onHighlightsChanged?.();
            showPillToast({
              message: nextFavorite ? '已收藏这句金句' : '已取消收藏',
              kind: nextFavorite ? 'checkin' : 'poke',
            });
          })
          .catch(() => {
            showPillToast({ message: '收藏状态没存进去，再点一次就好', kind: 'poke' });
          })
          .finally(() => {
            if (mountedRef.current) {
              setHighlightBusy(false);
            }
          });
        return;
      }
      // 尚未划线：新建一条已收藏的划线。
      void applyHighlight({ isFavorite: nextFavorite, sharedToClub: false }).then((saved) => {
        if (!saved) {
          return;
        }
        showPillToast({
          message: nextFavorite ? '已收藏这句金句' : '已取消收藏',
          kind: nextFavorite ? 'checkin' : 'poke',
        });
      });
    }, [
      applyHighlight,
      chapterNotes,
      guardChapterNotesNotReady,
      highlightBusy,
      isPreview,
      onHighlightsChanged,
      paragraphTarget,
      reloadChapterNotes,
    ]);

    /** 共享给书友：开关直接落库；未划线时顺手建一条划线条目（不改任何批注槽位）。 */
    const handleToggleShared = useCallback(() => {
      const target = paragraphTarget;
      if (target === null || highlightBusy || isPreview) {
        return;
      }
      // 与面板的置灰状态同一口径：不能共享时即使在途状态变化也不落库。
      if (!shareAvailability.canShare) {
        showPillToast({
          message: shareAvailability.reason === 'local_book' ? SHARE_COPY.disabledLocalBook : SHARE_COPY.disabledNoClub,
          kind: 'poke',
        });
        return;
      }
      // 共享位翻转；输入框里亲手写过且非空的未保存想法随共享位一起落库（绝不丢想法）。
      const sharePatch = planParagraphShareToggle({
        currentlyShared: target.highlight?.sharedToClub ?? false,
        draft: noteDraft,
      });
      void applyHighlight({
        isFavorite: target.highlight?.isFavorite ?? false,
        sharedToClub: sharePatch.sharedToClub,
        ...(sharePatch.note === undefined ? {} : { note: sharePatch.note }),
      }).then((saved) => {
        if (!saved) {
          return;
        }
        showPillToast({
          message: sharePatch.sharedToClub ? SHARE_COPY.toastOn : SHARE_COPY.toastOff,
          kind: sharePatch.sharedToClub ? 'checkin' : 'poke',
        });
      });
    }, [applyHighlight, highlightBusy, isPreview, noteDraft, paragraphTarget, shareAvailability]);

    /** 保存想法：空白即清空既有想法（划线保留）；全新且空想法不会凭空建划线。 */
    const handleSaveNote = useCallback(
      (note: string) => {
        const target = paragraphTarget;
        // 首屏划线未读完前不允许保存：空输入框会被误判为「清空想法」。
        if (target === null || highlightBusy || isPreview) {
          return;
        }
        if (guardChapterNotesNotReady()) {
          return;
        }
        const plan = planParagraphNoteSave({ highlight: target.highlight, note });
        if (plan.kind === 'close-empty') {
          updatePanel('none');
          return;
        }
        const { patch } = plan;
        void applyHighlight(patch).then((saved) => {
          if (!saved) {
            return;
          }
          // 保存成功后把草稿与落库值对齐；保存期间又改了输入框则保留新草稿。
          setNoteDraft((previous) => settleNoteDraftAfterSave(previous, patch.note));
          showPillToast({
            message: patch.note.length > 0 ? '想法已存好' : '已清空这段想法，划线保留着',
            kind: 'checkin',
          });
        });
      },
      [
        applyHighlight,
        chapterNotes,
        guardChapterNotesNotReady,
        highlightBusy,
        isPreview,
        paragraphTarget,
        updatePanel,
      ],
    );

    /** 软删除划线：划线与全部批注同事务标删，重复删除幂等。 */
    const handleDeleteHighlight = useCallback(
      (highlightId: string) => {
        if (highlightBusy || isPreview) {
          return;
        }
        if (guardChapterNotesNotReady()) {
          return;
        }
        const driver = getMobileDatabase();
        if (driver === null) {
          showPillToast({ message: '本地书房还没准备好，稍后再试一次', kind: 'poke' });
          return;
        }
        setHighlightBusy(true);
        void (async () => {
          try {
            const result = await softDeleteHighlight(driver, {
              highlightId,
              localDate: formatDeviceLocalDate(),
              nowMs: Date.now(),
            });
            if (result.deleted) {
              showPillToast({ message: '已删除这条划线与想法', kind: 'checkin' });
            }
            if (mountedRef.current) {
              // 删除的目标若是当前段落面板，连同未保存的想法草稿一起清掉。
              if (paragraphTarget?.highlight?.id === highlightId) {
                setNoteDraft(initialNoteDraftState(''));
              }
              setParagraphTarget(null);
              // 汇总面板保持打开，方便逐条清理；段落操作面板则随划线一起收起。
              if (panel === 'paragraph') {
                updatePanel('none');
              }
            }
            await reloadChapterNotes();
            onHighlightsChanged?.();
          } catch {
            showPillToast({ message: '这次没删掉，再点一次就好', kind: 'poke' });
          } finally {
            if (mountedRef.current) {
              setHighlightBusy(false);
            }
          }
        })();
      },
      [chapterNotes, guardChapterNotesNotReady, highlightBusy, isPreview, onHighlightsChanged, panel, paragraphTarget, reloadChapterNotes, updatePanel],
    );

    /** 轻点 / 长按正文段落：只读查阅模式绝不打开编辑面板。 */
    const handleOpenParagraph = useCallback(
      (index: number, quote: string) => {
        if (isPreview) {
          return;
        }
        // M3.5-D / C-M05：点开段落时若本章批注首读失败，立即自动触发一次重试。
        if (chapterNotesStatusRef.current === 'error') {
          void reloadChapterNotes();
        }
        setParagraphTarget({
          // 落库身份必须是真实章号（段落面板后续的划线写入全靠它）。
          chapterIndex: chapters[chapterSlotRef.current]?.chapterIndex ?? 0,
          paragraphIndex: index,
          quote,
          highlight: anchoredByParagraph.get(index) ?? null,
        });
        setPanel('paragraph');
        setConfirmReset(false);
        onPanelChange?.(true);
      },
      [anchoredByParagraph, chapters, isPreview, onPanelChange, reloadChapterNotes],
    );

    /* ---------------- AI 伴读（按需抽屉，零网络请求读设置） ---------------- */

    /** 收起伴读抽屉：先取消在飞请求，再收起面板（绝不让请求回写已卸载的 UI）。 */
    const closeCompanion = useCallback(() => {
      companionAbortRef.current?.abort();
      companionAbortRef.current = null;
      companionRequestIdRef.current += 1;
      setCompanionAsking(false);
      updatePanel('none');
    }, [updatePanel]);

    /**
     * 打开伴读抽屉。
     *
     * 每次打开只做一次本地 `readPublicAiSettings`（Keystore + app_meta，无网络；
     * 顺手清掉上一次的问答结果，避免把旧段落的回答展示到新段落上。
     */
    const openCompanion = useCallback(
      (target: CompanionTarget) => {
        const existing = anchoredByParagraph.get(target.paragraphIndex) ?? null;
        // 该段若已有 AI 伴读批注，收藏键直接显示「已收藏到本章想法」（幂等）。
        const alreadySaved =
          existing?.notes.some((note) => note.source === 'ai_companion') ?? false;
        setParagraphTarget(null);
        setCompanionTarget(target);
        setCompanionOutcome(null);
        setCompanionQuestion('');
        setCompanionSaved(alreadySaved);
        setCompanionHasApiKey(null);
        setCompanionAsking(false);
        setConfirmReset(false);
        setPanel('ai_companion');
        onPanelChange?.(true);
        const driver = getMobileDatabase();
        if (driver === null) {
          setCompanionHasApiKey(false);
          return;
        }
        void readPublicAiSettings(driver, expoSecureSecretStore)
          .then((settings) => {
            if (!mountedRef.current) {
              return;
            }
            setCompanionHasApiKey(settings.hasApiKey);
          })
          .catch(() => {
            if (mountedRef.current) {
              // 读不到就按「未配置」处理：引导去设置，绝不阻断阅读。
              setCompanionHasApiKey(false);
            }
          });
      },
      [anchoredByParagraph, onPanelChange],
    );

    /** 发起一次伴读提问（取消上一次在飞请求，保证结果永远来自最新一问）。 */
    const askCompanion = useCallback(
      async (question: string): Promise<AiCompanionOutcome> => {
        const target = companionTarget;
        const driver = getMobileDatabase();
        if (target === null || driver === null) {
          const copy = getErrorCopy('ai.network');
          const outcome: AiCompanionOutcome = {
            ok: false,
            errorCode: 'ai.network',
            copy,
            retryable: true,
          };
          if (mountedRef.current) {
            setCompanionQuestion(question);
            setCompanionOutcome(outcome);
          }
          return outcome;
        }

        companionAbortRef.current?.abort();
        const controller = new AbortController();
        companionAbortRef.current = controller;
        companionRequestIdRef.current += 1;
        const requestId = companionRequestIdRef.current;

        if (mountedRef.current) {
          setCompanionQuestion(question);
          setCompanionOutcome(null);
          setCompanionSaved(false);
          setCompanionAsking(true);
        }

        // 上下文只取当前章的前后相邻段（不进正文全文搜索，不跨章）。
        // `target.chapterIndex` 是真实章号：先换算数组槽位再取正文。
        const targetSlot = resolveChapterSlotIndex(chapters, target.chapterIndex);
        const chapterParagraphs = chapters[targetSlot]?.paragraphs ?? [];
        const chapterTitle = chapters[targetSlot]?.title ?? '';

        let outcome: AiCompanionOutcome;
        try {
          outcome = await askReaderPassageCompanion({
            driver,
            secretStore: expoSecureSecretStore,
            bookTitle: session.title,
            chapterTitle,
            selectedPassage: target.quote,
            question,
            surroundingContext: buildSurroundingContext(chapterParagraphs, target.paragraphIndex),
            fetch: resolveHostAiFetch() ?? (async () => {
              throw new Error('fetch unavailable');
            }),
            signal: controller.signal,
          });
        } catch {
          // 服务层已兜底所有错误，这里只防极端宿主异常；绝不透传原始异常。
          outcome = {
            ok: false,
            errorCode: 'ai.network',
            copy: getErrorCopy('ai.network'),
            retryable: true,
          };
        }

        if (requestId !== companionRequestIdRef.current) {
          // 已被更新的一问 / 收起抽屉取代：丢弃旧结果，绝不覆盖 UI。
          return outcome;
        }
        if (companionAbortRef.current === controller) {
          companionAbortRef.current = null;
        }
        if (mountedRef.current) {
          setCompanionAsking(false);
          setCompanionOutcome(outcome);
        }
        return outcome;
      },
      [chapters, companionTarget, session.title],
    );

    /** 收藏伴读结果为本章想法：走 `ai_companion` 槽位，绝不覆盖用户原想法。 */
    const saveCompanionAsNote = useCallback(async (): Promise<boolean> => {
      const target = companionTarget;
      const outcome = companionOutcome;
      if (target === null || outcome === null || !outcome.ok) {
        return false;
      }
      const driver = getMobileDatabase();
      if (driver === null) {
        showPillToast({ message: '本地书房还没准备好，稍后再试一次', kind: 'poke' });
        return false;
      }
      // 复用当前段落的既有划线：保留用户的收藏 / 共享状态与他自己写下的想法。
      const existing =
        anchoredByParagraph.get(target.paragraphIndex) ??
        null;
      const note = formatCompanionNoteBody(outcome, companionQuestion);
      try {
        await upsertParagraphHighlight(driver, {
          bookId: session.bookId,
          chapterIndex: target.chapterIndex,
          paragraphIndex: target.paragraphIndex,
          quote: target.quote,
          note,
          noteSource: 'ai_companion',
          isFavorite: existing?.isFavorite ?? true,
          sharedToClub: existing?.sharedToClub ?? false,
          highlightId: existing?.id,
          localDate: formatDeviceLocalDate(),
          nowMs: Date.now(),
        });
        if (mountedRef.current) {
          setCompanionSaved(true);
        }
        await reloadChapterNotes();
        onHighlightsChanged?.();
        showPillToast({ message: '已收藏到本章想法', kind: 'checkin' });
        return true;
      } catch {
        showPillToast({ message: '这条伴读没存进去，再点一次就好', kind: 'poke' });
        return false;
      }
    }, [
      anchoredByParagraph,
      companionOutcome,
      companionQuestion,
      companionTarget,
      onHighlightsChanged,
      reloadChapterNotes,
      session.bookId,
    ]);

    /** 「去设置」：宿主承接时交回宿主；缺省收起抽屉并温和提示（VAN-247 接入真实设置页）。 */
    const handleNavigateToSettings = useCallback(() => {
      closeCompanion();
      if (onNavigateToSettings !== undefined) {
        onNavigateToSettings();
        return;
      }
      showPillToast({
        message: '设置页将在今日与设置模块开放密钥填写，当前离线阅读与练习照常可用',
        kind: 'poke',
      });
    }, [closeCompanion, onNavigateToSettings]);

    /** 打开本章批注面板（汇总 / 全部）。 */
    const openChapterNotes = useCallback(      (scope: ChapterNotesScope) => {
        setNotesScope(scope);
        setParagraphTarget(null);
        setPanel('chapter_summary');
        setConfirmReset(false);
        onPanelChange?.(true);
      },
      [onPanelChange],
    );

    // 打开即把持久化纸色同步给宿主（StatusBar 联动），不等用户首次切换。
    useEffect(() => {
      onPaperThemeChange?.(paperKeyRef.current);
    }, [onPaperThemeChange, session]);

    /* ---------------- 纸色交叉淡化（单层纯色覆盖，绝不复制列表） ---------------- */
    const departingOpacity = useSharedValue(0);
    const crossfadeGenerationRef = useRef(0);
    const crossfadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearDepartingForGen = useCallback((gen: number) => {
      if (!mountedRef.current || gen !== crossfadeGenerationRef.current) {
        return;
      }
      if (crossfadeTimerRef.current !== null) {
        clearTimeout(crossfadeTimerRef.current);
        crossfadeTimerRef.current = null;
      }
      setDepartingPaper(null);
    }, []);

    const applyPaperTheme = useCallback(
      (
        nextKey: ReaderPaperKey,
        options: { readonly persist: boolean; readonly animate?: boolean },
      ) => {
        const currentKey = paperKeyRef.current;
        if (nextKey === currentKey) {
          onPaperThemeChange?.(nextKey);
          if (options.persist) {
            const driver = getMobileDatabase();
            if (driver !== null) {
              void saveReaderPreferences(driver, { paperTheme: nextKey }).catch(() => {
                // 偏好写入失败不打断阅读：下一次切换会再次尝试。
              });
            }
          }
          return;
        }
        const shouldAnimate = options.animate !== false;
        crossfadeGenerationRef.current += 1;
        const gen = crossfadeGenerationRef.current;
        if (crossfadeTimerRef.current !== null) {
          clearTimeout(crossfadeTimerRef.current);
          crossfadeTimerRef.current = null;
        }
        cancelAnimation(departingOpacity);
        if (shouldAnimate) {
          departingOpacity.value = 1;
          setDepartingPaper(readerPaperThemes[currentKey]);
        } else {
          departingOpacity.value = 0;
          setDepartingPaper(null);
        }
        setPaperKey(nextKey);
        paperKeyRef.current = nextKey;
        if (shouldAnimate) {
          const duration = reduceMotion ? REDUCED_MOTION_DURATION_MS : CROSSFADE_MS;
          crossfadeTimerRef.current = setTimeout(() => {
            clearDepartingForGen(gen);
          }, duration + 80);
          requestAnimationFrame(() => {
            if (!mountedRef.current || gen !== crossfadeGenerationRef.current) {
              return;
            }
            departingOpacity.value = withTiming(
              0,
              { duration, easing: Easing.out(Easing.quad) },
              (finished) => {
                'worklet';
                if (!finished) {
                  return;
                }
                runOnJS(clearDepartingForGen)(gen);
              },
            );
          });
        }
        onPaperThemeChange?.(nextKey);
        if (options.persist) {
          const driver = getMobileDatabase();
          if (driver !== null) {
            void saveReaderPreferences(driver, { paperTheme: nextKey }).catch(() => {
              // 偏好写入失败不打断阅读：下一次切换会再次尝试。
            });
          }
        }
      },
      [clearDepartingForGen, departingOpacity, onPaperThemeChange, reduceMotion],
    );

    const switchPaper = useCallback(
      (nextKey: ReaderPaperKey) => {
        hasManualPaperOverrideRef.current = true;
        followAppPersistPendingRef.current = false;
        autoAppliedNightRef.current = false;
        setFollowAppPaperTheme(false);
        applyPaperTheme(nextKey, { persist: true, animate: true });
      },
      [applyPaperTheme],
    );

    const restoreFollowAppPaper = useCallback(() => {
      const nextKey = resolveEffectiveReaderPaperTheme({
        savedPaperTheme: 'white',
        hasManualPaperOverride: false,
        isAppDark,
      });
      if (
        !hasManualPaperOverrideRef.current &&
        paperKeyRef.current === nextKey &&
        !followAppPersistPendingRef.current
      ) {
        return;
      }
      hasManualPaperOverrideRef.current = false;
      autoAppliedNightRef.current = isAppDark && nextKey === 'night';
      setFollowAppPaperTheme(true);
      const driver = getMobileDatabase();
      if (driver !== null) {
        followAppPersistPendingRef.current = true;
        void saveReaderPaperThemeMode(driver, 'follow_app')
          .then(() => {
            followAppPersistPendingRef.current = false;
          })
          .catch(() => {
            // 偏好写入失败保留标记：下一次点击可重试落库。
          });
      } else {
        followAppPersistPendingRef.current = true;
      }
      applyPaperTheme(nextKey, { persist: false, animate: true });
    }, [applyPaperTheme, isAppDark]);

    // 运行中全局深浅色切换：未手动锁死纸色时支持浅切深与深切浅双向联动。
    useEffect(() => {
      const prevIsDark = prevAppDarkRef.current;
      prevAppDarkRef.current = isAppDark;
      const nextKey = resolvePaperThemeOnAppDarkChange({
        currentPaperTheme: paperKeyRef.current,
        fallbackPaperTheme: hasManualPaperOverrideRef.current
          ? session.preferences.paperTheme
          : 'white',
        hasManualPaperOverride: hasManualPaperOverrideRef.current,
        autoAppliedNight: autoAppliedNightRef.current,
        prevIsDark,
        nextIsDark: isAppDark,
      });
      if (nextKey !== paperKeyRef.current) {
        if (!prevIsDark && isAppDark && !hasManualPaperOverrideRef.current && nextKey === 'night') {
          autoAppliedNightRef.current = true;
        } else if (prevIsDark && !isAppDark && !hasManualPaperOverrideRef.current) {
          autoAppliedNightRef.current = false;
        }
        applyPaperTheme(nextKey, { persist: false, animate: true });
      }
    }, [applyPaperTheme, isAppDark, session.preferences.paperTheme]);

    const departingStyle = useAnimatedStyle(() => ({ opacity: departingOpacity.value }));

    /* ---------------- 分页模式浮层顶栏（VAN-320 阶段 3B） ---------------- */
    // 显隐只驱动 opacity / translateY / pointerEvents：绝不改变正文容器尺寸，
    // 绝不动态隐藏系统状态栏，PagedReaderView 视口因此永不重分页。
    const topBarOpacity = useSharedValue(
      isPagedTurnMode(effectiveTurnMode) && !topBarVisible ? 0 : 1,
    );
    const topBarTranslate = useSharedValue(
      isPagedTurnMode(effectiveTurnMode) && !topBarVisible ? -BAR_HEIGHT : 0,
    );
    useEffect(() => {
      if (!isPagedTurnMode(effectiveTurnMode)) {
        topBarOpacity.value = 1;
        topBarTranslate.value = 0;
        return;
      }
      const duration = reduceMotion ? REDUCED_MOTION_DURATION_MS : 180;
      topBarOpacity.value = withTiming(topBarVisible ? 1 : 0, { duration });
      topBarTranslate.value = withTiming(topBarVisible ? 0 : -BAR_HEIGHT, { duration });
    }, [effectiveTurnMode, topBarVisible, topBarOpacity, topBarTranslate, reduceMotion]);
    const topBarAnimatedStyle = useAnimatedStyle(() => ({
      opacity: topBarOpacity.value,
      transform: [{ translateY: topBarTranslate.value }],
    }));
    const pagedTopBarPointerEvents: 'auto' | 'none' =
      isPagedTurnMode(effectiveTurnMode) && !topBarVisible ? 'none' : 'auto';
    // 任一面板打开时顶栏自动可见（分页模式浮层被面板遮罩盖住也无妨）。
    useEffect(() => {
      if (panel !== 'none') {
        setTopBarVisible(true);
      }
    }, [panel]);
    // 打开任意面板时，翻页首次指引立即消退并写入已看标记。
    useEffect(() => {
      if (panel !== 'none') {
        dismissPagedGuide();
      }
    }, [dismissPagedGuide, panel]);
    /** 分页轻点中间 40%：切换浮层顶栏显隐。 */
    const handlePagedToggleChrome = useCallback((): void => {
      setTopBarVisible((previous) => !previous);
      dismissPagedGuide();
    }, [dismissPagedGuide]);

    const lastPagedBoundaryFeedbackAtRef = useRef<number | null>(null);
    const handlePagedBoundaryFeedback = useCallback((edge: 'start' | 'end'): void => {
      const now = Date.now();
      const lastFeedbackAt = lastPagedBoundaryFeedbackAtRef.current;
      if (lastFeedbackAt !== null && now - lastFeedbackAt < PAGED_BOUNDARY_COOLDOWN_MS) {
        return;
      }
      lastPagedBoundaryFeedbackAtRef.current = now;
      showPillToast({ message: edge === 'start' ? '已经是第一页' : '已经是最后一页', kind: 'poke' });
    }, []);

    /**
     * 分页长按 / 批注角标回调：`PagedReaderView` 传来的即原完整段落全文，
     * 直接汇入既有段落面板入口（`paragraphTarget.quote` 永远是完整段落）。
     */
    const handlePagedOpenParagraph = useCallback(
      (chapterSlotArg: number, paragraphIndexArg: number, fullParagraphText: string): void => {
        if (chapterSlotRef.current !== chapterSlotArg) {
          chapterSlotRef.current = chapterSlotArg;
          setChapterSlot(chapterSlotArg);
        }
        handleOpenParagraph(paragraphIndexArg, fullParagraphText);
      },
      [handleOpenParagraph],
    );

    /* ---------------- 进度落盘（串行队列 + 节流，VAN-320 双锚点漏斗） ---------------- */
    /**
     * 唯一进度持久化漏斗（VAN-320 阶段 3A）。
     *
     * 所有路径（滚动、分页翻页提交、模式切换、切字号 / 切字体、切章、后台 flush、
     * `requestExit`、初始落点）100% 汇入这里；锚点统一经
     * `resolveReaderProgressAnchors` 计算（双锚点 + 完读保护），组件层绝不绕过。
     */
    const queueProgressSave = useCallback((): Promise<void> => {
      if (modeRef.current === 'evidence_preview') {
        return progressQueueRef.current;
      }
      const driver = getMobileDatabase();
      if (driver === null) {
        return progressQueueRef.current;
      }
      // M-12：在「排队那一刻」同步捕获真实章号与轮次，绝不能在异步回调里
      // 才去读 ref —— 否则 reset 前排队的旧滚动保存会偷拿到 reset 后的新 epoch，
      // 把旧章进度写回新轮次。
      const capturedSlot = chapterSlotRef.current;
      const capturedChapter = chapters[capturedSlot];
      const snapshot = {
        slotIndex: capturedSlot,
        chapterIndex: capturedChapter?.chapterIndex ?? 0,
        paragraphIndex: paragraphIndexRef.current,
        offset: offsetRef.current,
        localCharOffset: localCharOffsetRef.current,
        localAnchorContentHash:
          localAnchorContentHashRef.current ?? capturedChapter?.contentHash ?? null,
        reachedBookEnd: reachedEndRef.current,
        resetEpoch: epochRef.current,
      };
      // 双锚点统一口径（VAN-320）：resume 记当前段（末章真正到底才推进到末段），
      // furthest 带完读保护（未真正到底严禁推进末段），真实章号由纯函数换算。
      const anchors = resolveReaderProgressAnchors({
        chapterSlot: snapshot.slotIndex,
        chapters,
        resumeParagraphIndex: snapshot.paragraphIndex,
        reachedBookEnd: snapshot.reachedBookEnd,
      });
      progressQueueRef.current = progressQueueRef.current.then(async () => {
        try {
          await saveReaderProgress(driver, {
            bookId: session.bookId,
            chapterIndex: anchors.resumeAnchor.chapterIndex,
            paragraphIndex: anchors.resumeAnchor.paragraphIndex,
            furthestAnchor: anchors.furthestAnchor,
            localCharOffset: snapshot.localCharOffset,
            localAnchorContentHash: snapshot.localAnchorContentHash,
            localScrollOffset: snapshot.offset,
            localDate: formatDeviceLocalDate(),
            mode: modeRef.current,
            resetEpoch: snapshot.resetEpoch,
            nowMs: Date.now(),
          });
        } catch {
          // 落盘失败不阻断阅读；下次滚动 / 切章会重试。
        }
      });
      return progressQueueRef.current;
    }, [chapters, session.bookId]);

    const scheduleScrollFlush = useCallback(() => {
      // 只读查阅：滚动只改内存偏移，绝不排队写库（数据库层也有硬拦截，这里是第一道）。
      if (modeRef.current === 'evidence_preview') {
        return;
      }
      if (scrollTimerRef.current !== null) {
        clearTimeout(scrollTimerRef.current);
      }
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = null;
        void queueProgressSave();
      }, SCROLL_FLUSH_MS);
    }, [queueProgressSave]);


    /* ---------------- 分页模式（VAN-320 阶段 3A） ---------------- */
    /** 分页上报页信息 → 同步 refs/state → 汇入进度漏斗。 */
    const handlePagedPageChanged = useCallback(
      (info: PagedReaderPageInfo): void => {
        // M04-R2：页信息变化只做进度与状态同步（测量重排 / 页高退行 / 程序切章都会触发），
        // 真实用户翻页消费指引统一由 PagedReaderView 的显式 onUserTurn 驱动，绝不在此误消。
        pagedPageInfoRef.current = info;
        // 页码变化后允许朗读句在必要时再次触发自动翻页。
        ttsLastPagedNavKeyRef.current = '';
        reachedEndRef.current = info.reachedBookEnd;
        chapterSlotRef.current = info.chapterSlot;
        paragraphIndexRef.current = info.paragraphIndex;
        offsetRef.current = 0;
        localCharOffsetRef.current = info.localCharOffset;
        localAnchorContentHashRef.current = info.anchorContentHash;
        chapterRef.current = {
          paragraphCount: chapters[info.chapterSlot]?.paragraphCount ?? 0,
          isLast: info.chapterSlot >= chapters.length - 1,
        };
        if (chapterSlotRef.current !== chapterSlot) {
          setChapterSlot(info.chapterSlot);
        }
        if (paragraphIndexRef.current !== paragraphIndex) {
          setParagraphIndex(info.paragraphIndex);
        }
        void queueProgressSave();
      },
      [chapters, chapterSlot, paragraphIndex, queueProgressSave],
    );

    /** 分页内部跨章时同步外层槽位（顶栏章名 / 目录高亮跟随）。 */
    const handlePagedChapterSlotChange = useCallback(
      (slot: number): void => {
        if (slot === chapterSlotRef.current) {
          return;
        }
        const targetChapterIndex = chapters[slot]?.chapterIndex ?? slot;
        // 手动分页跨章：切到非朗读章则防拉回；切回朗读章则解除。
        syncTtsChapterDetachRef.current(targetChapterIndex);
        chapterSlotRef.current = slot;
        setChapterSlot(slot);
      },
      [chapters, session.bookId],
    );

    /**
     * 冻结当前分页页首切片为导航锚点（R03：切字号 / 切字体 / 切回滚动前调用）。
     *
     * 优先取 `onPageChanged` 缓存的页首切片；`PagedReaderView` 内部经
     * `mapAnchorToPageIndex` 落页，哈希不匹配或越界时安全回落章首。
     */
    const freezePagedAnchor = useCallback((): PagedReaderNavigation => {
      const info = pagedPageInfoRef.current;
      const slot = info?.chapterSlot ?? chapterSlotRef.current;
      const paragraphIndexFrozen = info?.paragraphIndex ?? paragraphIndexRef.current;
      const charStart = info?.localCharOffset ?? localCharOffsetRef.current;
      const anchorHash = info?.anchorContentHash ?? localAnchorContentHashRef.current;
      navigationTokenRef.current += 1;
      return {
        token: navigationTokenRef.current,
        chapterSlot: slot,
        paragraphIndex: paragraphIndexFrozen,
        localCharOffset: charStart,
        anchorContentHash: anchorHash,
      };
    }, []);

    /** 分页模式下切字号 / 切字体：冻结页首切片 + 递增 token 精准落页 + 汇入漏斗。 */
    const remapPagedForTypography = useCallback((): void => {
      if (!isPagedTurnMode(effectiveTurnMode)) {
        return;
      }
      const navigation = freezePagedAnchor();
      setPagedNavigation(navigation);
      void queueProgressSave();
    }, [effectiveTurnMode, freezePagedAnchor, queueProgressSave]);

    /**
     * 分页 → 滚动：冻结当前页首切片，让滚动列表挂载后按该段落回锚。
     *
     * 冻结的段落与哈希写回 refs/state；`tryRestoreScroll` / 字号回锚 effect
     * 复用现有 `scrollToIndex` 逻辑落段。分页续读的字符偏移在滚动模式下
     * 不参与像素续读（滚动续读口径是段落索引 + 像素偏移），故记录为段首。
     */
    const switchToScrollFromPaged = useCallback((): void => {
      const info = pagedPageInfoRef.current;
      const navigation = freezePagedAnchor();
      const slot = navigation.chapterSlot;
      const frozenParagraph = navigation.paragraphIndex;
      // 切回滚动：按段落索引回锚（页首切片即滚动回锚段落）。
      clearScrollRestore();
      chapterSlotRef.current = slot;
      paragraphIndexRef.current = frozenParagraph;
      offsetRef.current = 0;
      restoreTargetRef.current = 0;
      restoredRef.current = false;
      restoreGuardUntilRef.current = Date.now() + 800;
      reachedEndRef.current = false;
      localCharOffsetRef.current = navigation.localCharOffset ?? 0;
      localAnchorContentHashRef.current = navigation.anchorContentHash ?? null;
      chapterRef.current = {
        paragraphCount: chapters[slot]?.paragraphCount ?? 0,
        isLast: slot >= chapters.length - 1,
      };
      setChapterSlot(slot);
      setParagraphIndex(frozenParagraph);
      setTurnMode('scroll');
      turnModeRef.current = 'scroll';
      void queueProgressSave();
      if (info !== null && info.chapterSlot === slot) {
        // 分页页首切片即当前阅读位置，滚动挂载后按段落索引回锚即可。
      }
    }, [chapters, clearScrollRestore, freezePagedAnchor, queueProgressSave]);

    /**
     * 按内容区累计高度定位当前滚动段落（不依赖 FlatList 12% 可视阈值）。
     *
     * `renderParagraph` 的 onLayout 在 FlatList cell 内，y 相对 cell 而非内容区；
     * 因此这里用「章节头 y + 高度 + 前面各段实测高度 + 段间距」累计出当前段
     * 在内容区里的真实 top，供超长跨屏段换算段内比例。前面段落高度缺失
     * （例如首次直接跳读章中）时返回 null，由调用方回退到当前段自身指标。
     */
    const resolveScrollParagraphAtOffset = useCallback((): {
      readonly paragraphIndex: number;
      readonly y: number;
      readonly height: number;
    } | null => {
      const items = paragraphItemsRef.current;
      if (items.length === 0) {
        return null;
      }
      const offset = Math.max(0, offsetRef.current);
      const header = headerLayoutRef.current;
      const gap = paragraphGapRef.current;
      let y = header.y + header.height;
      for (const item of items) {
        const metric = paragraphMetricsRef.current.get(item.index);
        if (metric === undefined || !(metric.height > 0)) {
          return null;
        }
        const nextY = y + metric.height + gap;
        if (offset >= y && offset < nextY) {
          return { paragraphIndex: item.index, y, height: metric.height };
        }
        y = nextY;
      }
      const lastItem = items[items.length - 1];
      const lastMetric =
        lastItem === undefined ? undefined : paragraphMetricsRef.current.get(lastItem.index);
      if (lastItem !== undefined && lastMetric !== undefined && lastMetric.height > 0) {
        return {
          paragraphIndex: lastItem.index,
          y: Math.max(0, y - lastMetric.height - gap),
          height: lastMetric.height,
        };
      }
      return null;
    }, []);

    /**
     * 滚动 → 分页（R03）：常规段按段首落页；超长跨屏段（段高 > 视口高）按
     * 可视比例经 `approximateCharOffsetFromScrollRatio` 换算字符偏移，
     * 精准落在该长段中部对应页，绝不跳回段首。左右滑页与仿真翻页共用此路径，
     * 仅在落页时把目标分页模式写入 state（`nextPagedMode`）。
     */
    const switchToSlideFromScroll = useCallback(
      (nextPagedMode: 'slide' | 'curl' = 'slide'): void => {
        const slot = chapterSlotRef.current;
        const resolved = resolveScrollParagraphAtOffset();
        const paragraph = resolved?.paragraphIndex ?? paragraphIndexRef.current;
        const chapter = chapters[slot];
        const paragraphText = chapter?.paragraphs[paragraph] ?? '';
        let localCharOffset = 0;
        const stored = paragraphMetricsRef.current.get(paragraph);
        const metrics =
          resolved !== null
            ? { y: resolved.y, height: resolved.height }
            : stored !== undefined && stored.height > 0
              ? {
                  y: stored.y > 0 ? stored.y : Math.max(0, offsetRef.current),
                  height: stored.height,
                }
              : undefined;
        const viewportHeight = listHeightRef.current;
        if (
          metrics !== undefined &&
          metrics.height > viewportHeight &&
          paragraphText.length > 0
        ) {
          // 超长跨屏段：当前偏移落在段内的比例（钳到 0..1）换算字符偏移。
          const ratio = Math.min(1, Math.max(0, (offsetRef.current - metrics.y) / metrics.height));
          localCharOffset = approximateCharOffsetFromScrollRatio(
            paragraphText.length,
            ratio,
          );
        }
        navigationTokenRef.current += 1;
        const navigation: PagedReaderNavigation = {
          token: navigationTokenRef.current,
          chapterSlot: slot,
          paragraphIndex: paragraph,
          localCharOffset,
          anchorContentHash: chapter?.contentHash ?? null,
        };
        pagedPageInfoRef.current = null;
        // 切模式锚点对齐产生的页信息变化不触发 onUserTurn，绝不误消指引。
        setPagedNavigation(navigation);
        localCharOffsetRef.current = localCharOffset;
        localAnchorContentHashRef.current = chapter?.contentHash ?? null;
        turnModeRef.current = nextPagedMode;
        setTurnMode(nextPagedMode);
        void queueProgressSave();
      },
      [chapters, queueProgressSave, resolveScrollParagraphAtOffset],
    );

    /** Aa 面板「翻页方式」三档切换入口（查阅模式绝不进入）。 */
    const changeTurnMode = useCallback(
      (next: ReaderTurnMode): void => {
        if (isPreview) {
          return;
        }
        const previous = turnModeRef.current;
        if (next === previous) {
          return;
        }
        const wasPaged = isPagedTurnMode(previous);
        if (!wasPaged && isPagedTurnMode(next)) {
          // scroll → 分页：复用 R03 长段可视比例重映射；slide / curl 共用同一落页路径。
          setPagedViewportReady(false);
          switchToSlideFromScroll(next);
        } else if (wasPaged && !isPagedTurnMode(next)) {
          // 分页 → scroll：冻结当前页首切片并按该段落锚回滚动列表。
          switchToScrollFromPaged();
        } else {
          // slide ↔ curl：同一分页视口内原地切换翻页动效，不重建导航 / 不改页码与锚点。
          turnModeRef.current = next;
          setTurnMode(next);
        }
        // 偏好持久化：写入失败不阻断当前会话（本会话内已实时切换）。
        const driver = getMobileDatabase();
        if (driver !== null) {
          void saveReaderPreferences(driver, { turnMode: next }).catch(() => {
            // 偏好写入失败不阻断当前会话。
          });
        }
      },
      [isPreview, switchToScrollFromPaged, switchToSlideFromScroll],
    );

    /**
     * 切正文字体：分页模式冻结页首切片精准落页（不重置到段首），
     * 滚动模式直接汇入进度漏斗。首次挂载（初始字体到货）不触发。
     */
    const lastBodyFontRef = useRef(session.preferences.fontFamily);
    useEffect(() => {
      const previous = lastBodyFontRef.current;
      lastBodyFontRef.current = selectedBodyFont;
      if (previous === selectedBodyFont) {
        return;
      }
      if (isPagedTurnMode(turnModeRef.current)) {
        remapPagedForTypography();
        return;
      }
      void queueProgressSave();
    }, [selectedBodyFont, remapPagedForTypography, queueProgressSave]);
    /* ---------------- 有效阅读计时（M-11：按自然日分桶 + 单飞排空） ---------------- */
    /**
     * 排空待写秒数。
     *
     * 关键语义：
     * - 按本地日历日逐桶写库：跨过 00:00 后昨天的残余秒数仍记在昨天；
     * - 单飞：同一时刻最多一轮排空在飞；期间的调用会**等待**当前轮，再继续排空
     *   期间新攒下的桶，因此 `await flushSeconds()` 返回时所有已攒秒数 100% 落盘；
     * - 某桶写失败时把该桶秒数退回原桶，下一次 tick 再试（绝不丢秒）。
     */
    const flushSeconds = useCallback((): Promise<void> => {
      const driver = getMobileDatabase();
      if (driver === null || modeRef.current !== 'reading') {
        return Promise.resolve();
      }
      const state = secondsRef.current;
      const run = async (): Promise<void> => {
        // 循环排空：每圈把桶按日期升序快照（纯函数），逐桶写；期间新攒的秒数会落到
        // 桶里，由同一圈之后的下一圈继续排空（因此 await 返回时已攒秒数全部落盘）。
        for (;;) {
          const buckets = listPendingSecondsBuckets(state.pendingByDate);
          if (buckets.length === 0) {
            state.pendingByDate.clear();
            return;
          }
          let failed = false;
          for (const { date: bucketDate, seconds: delta } of buckets) {
            // 先从桶里扣除，失败时再退回（期间新 tick 累加的秒数不会被覆盖）。
            const remaining = (state.pendingByDate.get(bucketDate) ?? 0) - delta;
            if (remaining > 0) {
              state.pendingByDate.set(bucketDate, remaining);
            } else {
              state.pendingByDate.delete(bucketDate);
            }
            try {
              const result = await recordActiveReadingTime(driver, {
                bookId: session.bookId,
                localDate: bucketDate,
                deltaSeconds: delta,
                nowMs: Date.now(),
              });
              // 只有当前自然日桶的返回结果才代表「今天」的累计与领奖状态。
              if (bucketDate === state.activeDate) {
                state.known = result.activeSeconds;
                state.rewarded = result.clientEventId !== null;
              }
              if (result.newlyRewarded) {
                showPillToast({ message: '今日有效阅读满三分钟', kind: 'score', points: '+2' });
              }
            } catch {
              // 写失败：把秒数退回该日期桶，并结束本轮（避免死循环重试）。
              failed = true;
              state.pendingByDate.set(
                bucketDate,
                (state.pendingByDate.get(bucketDate) ?? 0) + delta,
              );
            }
          }
          if (failed) {
            return;
          }
        }
      };
      const settle = (promise: Promise<void>): Promise<void> => {
        const tracked = promise.then(
          () => {
            if (state.flushPromise === tracked) {
              state.flushPromise = null;
            }
          },
          () => {
            if (state.flushPromise === tracked) {
              state.flushPromise = null;
            }
          },
        );
        state.flushPromise = tracked;
        return tracked;
      };
      if (state.flushPromise !== null) {
        // 已有排空在飞：等它结束后再跑一轮，保证调用方 await 到「全部落盘」。
        const tail = state.flushPromise.then(run, run);
        return settle(tail);
      }
      return settle(run());
    }, [session.bookId]);

    useEffect(() => {
      flushSecondsRef.current = flushSeconds;
    }, [flushSeconds]);

    useEffect(() => {
      if (mode !== 'reading') {
        return undefined;
      }
      let cancelled = false;
      const driver = getMobileDatabase();
      if (driver !== null) {
        void readDailyReadingState(driver, formatDeviceLocalDate())
          .then((state) => {
            if (!cancelled) {
              secondsRef.current.known = state.activeSeconds;
              secondsRef.current.rewarded = state.rewardClientEventId !== null;
            }
          })
          .catch(() => {
            // 读不到就按 0 起算；写库时服务层仍会读真实累计。
          });
      }
      return () => {
        cancelled = true;
      };
    }, [mode]);

    /* ---------------- 离线听书（VAN-430 / VAN-431） ---------------- */
    useEffect(() => {
      ttsStateRef.current = ttsState;
    }, [ttsState]);
    useEffect(() => {
      ttsMiniBarVisibleRef.current = ttsMiniBarVisible;
    }, [ttsMiniBarVisible]);
    useEffect(() => {
      ttsVoiceStatusesRef.current = ttsVoiceStatuses;
    }, [ttsVoiceStatuses]);

    /**
     * 有效听书时长同步入账：复用应用根共享的 `flushTtsListeningSecondsByBook`，
     * 按原生上报的真实 bookId 逐书分片写入 `recordActiveReadingTime`（写库失败退回原生书桶），
     * 彻底消除跨书错账与丢账；只读查阅模式不触发。
     */
    const flushTtsListeningSeconds = useCallback(
      (_forceForCurrentBook = false): Promise<void> => {
        if (isPreview) {
          return Promise.resolve();
        }
        return flushTtsListeningSecondsByBook({
          getDatabase: getMobileDatabase,
          drainListeningSecondsByBook: drainTtsListeningSecondsByBook,
          restoreListeningSeconds: restoreTtsListeningSeconds,
          recordActiveReadingTime,
          onReward: () => {
            showPillToast({ message: '今日有效阅读满三分钟', kind: 'score', points: '+2' });
          },
        });
      },
      [isPreview],
    );

    useEffect(() => {
      flushTtsListeningSecondsRef.current = flushTtsListeningSeconds;
    }, [flushTtsListeningSeconds]);

    const refreshVoiceStatuses = useCallback((): Promise<void> => {
      return getVoiceStatuses().then((statuses) => {
        if (mountedRef.current) {
          setTtsVoiceStatuses(statuses);
        }
      });
    }, []);

    const applyDownloadState = useCallback(
      (voiceId: TtsVoiceId, patch: Partial<TtsVoiceDownloadState>): void => {
        setTtsDownloads((previous) => ({
          ...previous,
          [voiceId]: { ...previous[voiceId], ...patch },
        }));
      },
      [],
    );

    // 手动切章 / 从头重读：同步脱离态、跟随意图与残留高亮 / 跟随状态。
    syncTtsChapterDetachRef.current = (targetChapterIndex: number): void => {
      ttsJumpOpSeqRef.current += 1;
      if (
        ttsPendingAttachChapterRef.current !== null &&
        ttsPendingAttachChapterRef.current !== targetChapterIndex
      ) {
        // 切听在途用户又翻去别的章：立即作废待确认跟随目标，防止迟到的确认事件拉回。
        ttsPendingAttachChapterRef.current = null;
      }
      if (!isActiveTtsState(ttsStateRef.current) || ttsBookIdRef.current !== session.bookId) {
        return;
      }
      const nextDetached = ttsSessionChapterIndexRef.current !== targetChapterIndex;
      const boundSessionId =
        ttsStateRef.current === 'loading' ? null : ttsActiveSessionIdRef.current;
      ttsManualChapterDetachedRef.current = nextDetached;
      setTtsManualDetached(nextDetached);
      if (nextDetached) {
        markTtsFollowDetached(session.bookId, boundSessionId);
        ttsHighlightRef.current = null;
        setTtsHighlight(null);
        setTtsFollowVisible(false);
        if (scrollFollowTimerRef.current !== null) {
          clearTimeout(scrollFollowTimerRef.current);
          scrollFollowTimerRef.current = null;
        }
        scrollFollowRef.current = resumeTtsScrollFollow();
        ttsLastPagedNavKeyRef.current = '';
        ttsLastScrollParagraphRef.current = null;
        ttsLastSaveKeyRef.current = '';
        return;
      }
      markTtsFollowAttached(session.bookId, boundSessionId);
    };

    /** 以当前阅读位置（章 / 段 / 段内偏移）启动本章朗读；跨章续播可覆盖章槽并携带来源会话号。 */
    const startTtsForCurrentChapter = useCallback(async (
      options?: {
        readonly isChapterContinuation?: boolean;
        readonly chapterSlotOverride?: number;
        readonly expectedPlaybackSessionId?: number;
        readonly expectedSourceChapterIndex?: number;
        readonly keepDetached?: boolean;
      },
    ): Promise<boolean> => {
      if (isPreview) {
        return false;
      }
      const isContinuation = options?.isChapterContinuation === true;
      const slot = clampChapterIndex(
        options?.chapterSlotOverride !== undefined ? options.chapterSlotOverride : chapterSlotRef.current,
        chapters.length,
      );
      const chapter = chapters[slot];
      if (chapter === undefined) {
        return false;
      }
      const paragraphs = buildTtsChapterParagraphs(chapter.title, chapter.paragraphs);
      if (paragraphs.length === 0) {
        if (!isContinuation) {
          showPillToast({ message: '这一章还没有可朗读的正文', kind: 'poke' });
        }
        return false;
      }
      const start = resolveTtsStartPosition({
        paragraphs,
        currentParagraphIndex: isContinuation ? 0 : paragraphIndexRef.current,
        currentLocalCharOffset: isContinuation ? 0 : localCharOffsetRef.current,
      });
      if (start === null) {
        return false;
      }
      const sleepMode = ttsSleepTimerRef.current;
      const payload: TtsPlaybackPayload = {
        bookId: session.bookId,
        bookTitle: session.title,
        chapterIndex: chapter.chapterIndex,
        chapterSlot: slot,
        chapterTitle: chapter.title,
        paragraphs,
        startParagraphIndex: start.startParagraphIndex,
        startUtf16Offset: start.startUtf16Offset,
        voiceId: ttsVoiceIdRef.current,
        speed: ttsSpeedRef.current,
        sleepTimerMode: sleepMode,
        sleepTimerMinutes: resolveTtsSleepTimerMinutes(sleepMode),
        isChapterContinuation: isContinuation,
        ...(typeof options?.expectedPlaybackSessionId === 'number'
          ? { expectedPlaybackSessionId: options.expectedPlaybackSessionId }
          : {}),
        ...(typeof options?.expectedSourceChapterIndex === 'number'
          ? { expectedSourceChapterIndex: options.expectedSourceChapterIndex }
          : {}),
      };
      // 乐观态切换必须发生在 startPlayback 之前：原生会在 Promise resolve 前
      // 依次派发 loading / playing 事件，绝不能在其后把已进入的 playing 覆盖回 loading。
      const prevBookId = ttsBookIdRef.current;
      const prevVisible = ttsMiniBarVisibleRef.current;
      const prevState = ttsStateRef.current;
      const prevSessionChapterIndex = ttsSessionChapterIndexRef.current;
      const prevActiveSessionId = ttsActiveSessionIdRef.current;
      const stateSeqAtStart = ttsStateEventSeqRef.current;
      const errorSeqAtStart = ttsErrorEventSeqRef.current;
      const pendingAttach = !isContinuation && options?.keepDetached !== true;
      let startOpSeq = 0;
      if (pendingAttach) {
        startOpSeq = (ttsStartOpSeqRef.current += 1);
        ttsJumpOpSeqRef.current += 1;
        // 三阶段切听：确认新会话前绝不提前解除脱离标记与跟随意图（启动失败仍完整保留原脱离保护）。
        ttsPendingAttachChapterRef.current = chapter.chapterIndex;
        if (prevBookId === session.bookId && isActiveTtsState(prevState)) {
          // 本书正在切听另一章 / 新起点：屏蔽旧会话在途 60ms 进度与旧活跃态事件。
          ttsSwitchingFromSessionRef.current = prevActiveSessionId ?? 0;
        } else {
          ttsSwitchingFromSessionRef.current = null;
          if (scrollFollowTimerRef.current !== null) {
            clearTimeout(scrollFollowTimerRef.current);
            scrollFollowTimerRef.current = null;
          }
          scrollFollowRef.current = resumeTtsScrollFollow();
          ttsHighlightRef.current = null;
          setTtsHighlight(null);
          setTtsFollowVisible(false);
          ttsLastPagedNavKeyRef.current = '';
          ttsLastScrollParagraphRef.current = null;
          ttsLastSaveKeyRef.current = '';
        }
      }
      ttsBookIdRef.current = session.bookId;
      ttsMiniBarVisibleRef.current = true;
      setTtsMiniBarVisible(true);
      ttsSessionChapterIndexRef.current = chapter.chapterIndex;
      setTtsSessionChapterIndex(chapter.chapterIndex);
      if (prevState !== 'playing') {
        ttsStateRef.current = 'loading';
        setTtsState('loading');
      }
      const ok = await startPlayback(payload);
      if (!ok) {
        if (pendingAttach && startOpSeq === ttsStartOpSeqRef.current) {
          // 启动失败：撤销在途切听标记，原有的脱离标记与跟随意图自始至终未被破坏。
          ttsSwitchingFromSessionRef.current = null;
          ttsPendingAttachChapterRef.current = null;
        }
        if (ttsStateEventSeqRef.current === stateSeqAtStart) {
          ttsBookIdRef.current = prevBookId;
          ttsMiniBarVisibleRef.current = prevVisible;
          ttsStateRef.current = prevState;
          ttsSessionChapterIndexRef.current = prevSessionChapterIndex;
          if (mountedRef.current) {
            setTtsMiniBarVisible(prevVisible);
            setTtsState(prevState);
            setTtsSessionChapterIndex(prevSessionChapterIndex);
          }
        }
        if (!isContinuation) {
          // 原生错误回调已给出具体原因时，不再用通用文案覆盖；
          // 跨章续播被原生拒绝（定时到期 / 重复事件 / 并发认领）属正常收敛，绝不误报启动失败。
          if (ttsErrorEventSeqRef.current === errorSeqAtStart) {
            showPillToast({ message: '离线朗读没能启动，请稍后再试', kind: 'poke' });
          }
        }
        return false;
      }
      if (pendingAttach && startOpSeq === ttsStartOpSeqRef.current) {
        ttsSwitchingFromSessionRef.current = null;
        if (
          ttsPendingAttachChapterRef.current === chapter.chapterIndex &&
          chapterSlotRef.current === slot
        ) {
          // 新会话已确认且用户等待期间未再次手动切走：正式提交解除脱离。
          ttsPendingAttachChapterRef.current = null;
          if (scrollFollowTimerRef.current !== null) {
            clearTimeout(scrollFollowTimerRef.current);
            scrollFollowTimerRef.current = null;
          }
          scrollFollowRef.current = resumeTtsScrollFollow();
          ttsHighlightRef.current = null;
          setTtsHighlight(null);
          setTtsFollowVisible(false);
          ttsLastPagedNavKeyRef.current = '';
          ttsLastScrollParagraphRef.current = null;
          ttsLastSaveKeyRef.current = '';
          ttsManualChapterDetachedRef.current = false;
          setTtsManualDetached(false);
          markTtsFollowAttached(session.bookId, ttsActiveSessionIdRef.current);
        }
      }
      if (
        isContinuation &&
        options?.keepDetached === true &&
        typeof options.expectedPlaybackSessionId === 'number'
      ) {
        // 脱离态跨章续播成功：跟随意图（脱离）无缝延续到新会话。
        inheritTtsFollowIntentSession(session.bookId, options.expectedPlaybackSessionId, null);
      }
      if (ttsStateRef.current === 'idle') {
        ttsStateRef.current = 'loading';
        setTtsState('loading');
      }
      return true;
    }, [chapters, isPreview, session.bookId, session.title]);

    const handleAudioKeyPress = useCallback((): void => {
      if (isPreview) {
        return;
      }
      if (!isGlintTtsAvailable()) {
        showPillToast({ message: '当前版本暂未内置离线语音引擎', kind: 'poke' });
        return;
      }
      if (isActiveTtsState(ttsStateRef.current) && ttsBookIdRef.current === session.bookId) {
        togglePanel('tts');
        return;
      }
      void startTtsForCurrentChapter();
    }, [isPreview, session.bookId, startTtsForCurrentChapter, togglePanel]);

    const handleToggleTtsPlayPause = useCallback((): void => {
      if (isPreview) {
        return;
      }
      const state = ttsStateRef.current;
      if (state === 'loading') {
        // 准备中防重入：绝不在启动等待窗口内重复触发 startTtsForCurrentChapter。
        return;
      }
      if (state === 'playing') {
        void pausePlayback();
        return;
      }
      if (state === 'paused') {
        void resumePlayback();
        return;
      }
      void startTtsForCurrentChapter();
    }, [isPreview, startTtsForCurrentChapter]);

    const handleTtsNext = useCallback((): void => {
      if (isPreview) {
        return;
      }
      void nextTtsSentence();
    }, [isPreview]);

    const handleTtsPrev = useCallback((): void => {
      if (isPreview) {
        return;
      }
      void prevTtsSentence();
    }, [isPreview]);

    const handleSelectSpeed = useCallback(
      (speed: TtsSpeed): void => {
        if (isPreview) {
          return;
        }
        const opSeq = (ttsSpeedOpSeqRef.current += 1);
        const hasActiveSession =
          isActiveTtsState(ttsStateRef.current) && ttsBookIdRef.current === session.bookId;
        if (!hasActiveSession) {
          // 当前无活跃会话：直接提交偏好供下次开播使用。
          ttsSpeedRef.current = speed;
          if (mountedRef.current) {
            setTtsSpeed(speed);
          }
          const driver = getMobileDatabase();
          if (driver !== null) {
            void setTtsPreferences(driver, { speed }).catch(() => {
              // 偏好写入失败不阻断当前会话。
            });
          }
          return;
        }
        void (async () => {
          const ok = await setNativeTtsSpeed(speed, ttsActiveSessionIdRef.current);
          if (opSeq !== ttsSpeedOpSeqRef.current) {
            // 过期操作结果：只认最新一次点选。
            return;
          }
          if (ok !== true) {
            // 原生确认失败：保持旧语速不动，温和提示。
            if (mountedRef.current) {
              showPillToast({ message: '语速切换没有成功，请稍后再试', kind: 'poke' });
            }
            return;
          }
          ttsSpeedRef.current = speed;
          if (mountedRef.current) {
            setTtsSpeed(speed);
          }
          const driver = getMobileDatabase();
          if (driver !== null) {
            void setTtsPreferences(driver, { speed }).catch(() => {
              // 偏好写入失败不阻断当前会话。
            });
          }
        })();
      },
      [isPreview, session.bookId],
    );

    const handleSelectSleepTimer = useCallback(
      (preset: TtsSleepTimerPreset): void => {
        if (isPreview) {
          return;
        }
        const opSeq = (ttsSleepOpSeqRef.current += 1);
        const minutes = resolveTtsSleepTimerMinutes(preset);
        const hasActiveSession =
          isActiveTtsState(ttsStateRef.current) && ttsBookIdRef.current === session.bookId;
        if (!hasActiveSession) {
          if (preset === 'off') {
            ttsSleepTimerRef.current = 'off';
            if (mountedRef.current) {
              setTtsSleepTimerState('off');
              setTtsSleepRemainingMs(null);
            }
            ttsSleepDeadlineMsRef.current = 0;
            return;
          }
          // 无活跃会话时绝不在界面上造假倒计时。
          if (mountedRef.current) {
            showPillToast({ message: '开始听书后可设置定时关闭', kind: 'poke' });
          }
          return;
        }
        void (async () => {
          const ok = await setNativeTtsSleepTimer(preset, minutes, ttsActiveSessionIdRef.current);
          if (opSeq !== ttsSleepOpSeqRef.current) {
            // 过期操作结果：只认最新一次点选。
            return;
          }
          if (ok !== true) {
            // 原生确认失败：保持旧定时不动，温和提示。
            if (mountedRef.current) {
              showPillToast({ message: '定时关闭没有设置成功，请稍后再试', kind: 'poke' });
            }
            return;
          }
          ttsSleepTimerRef.current = preset;
          if (mountedRef.current) {
            setTtsSleepTimerState(preset);
          }
          if (minutes > 0) {
            const remainingMs = minutes * 60 * 1000;
            if (mountedRef.current) {
              setTtsSleepRemainingMs(remainingMs);
            }
            ttsSleepDeadlineMsRef.current = Date.now() + remainingMs;
          } else {
            if (mountedRef.current) {
              setTtsSleepRemainingMs(null);
            }
            ttsSleepDeadlineMsRef.current = 0;
          }
        })();
      },
      [isPreview, session.bookId],
    );

    const handleSelectVoice = useCallback(
      (voiceId: TtsVoiceId): void => {
        if (isPreview) {
          return;
        }
        void (async () => {
          const ok = await setNativeTtsVoice(voiceId);
          if (ok !== true) {
            // 原生切换失败：保持原音色，绝不提前改写状态与偏好。
            if (mountedRef.current) {
              showPillToast({ message: '切换音色没有成功，请稍后再试', kind: 'poke' });
            }
            return;
          }
          ttsVoiceIdRef.current = voiceId;
          if (mountedRef.current) {
            setTtsVoiceId(voiceId);
          }
          const driver = getMobileDatabase();
          if (driver !== null) {
            void setTtsPreferences(driver, { voiceId }).catch(() => {
              // 偏好写入失败不阻断当前会话。
            });
          }
        })();
      },
      [isPreview],
    );

    const handleDownloadVoice = useCallback(
      (voiceId: TtsVoiceId): void => {
        if (isPreview) {
          return;
        }
        if (ttsDownloadingVoicesRef.current.has(voiceId)) {
          return;
        }
        ttsDownloadingVoicesRef.current.add(voiceId);
        applyDownloadState(voiceId, { downloading: true, percent: 0, error: null });
        void downloadVoice(voiceId)
          .then((result) => {
            if (!mountedRef.current) {
              return;
            }
            if (result.success) {
              applyDownloadState(voiceId, { downloading: false, percent: 100, error: null });
              void refreshVoiceStatuses();
              return;
            }
            if (result.status === 'cancelled') {
              applyDownloadState(voiceId, { downloading: false, percent: 0, error: null });
              return;
            }
            applyDownloadState(voiceId, {
              downloading: false,
              percent: 0,
              error: result.error ?? 'download_failed',
            });
            showPillToast({ message: '音色下载没有成功，请重试', kind: 'poke' });
          })
          .finally(() => {
            ttsDownloadingVoicesRef.current.delete(voiceId);
          });
      },
      [applyDownloadState, isPreview, refreshVoiceStatuses],
    );

    const handleCancelVoiceDownload = useCallback(
      (voiceId: TtsVoiceId): void => {
        if (isPreview) {
          return;
        }
        void cancelVoiceDownload(voiceId).then(() => {
          if (!mountedRef.current) {
            return;
          }
          applyDownloadState(voiceId, { downloading: false, percent: 0, error: null });
        });
      },
      [applyDownloadState, isPreview],
    );

    const handleDeleteVoice = useCallback(
      (voiceId: TtsVoiceId): void => {
        if (isPreview) {
          return;
        }
        const activeBeforeDelete = ttsVoiceIdRef.current;
        void deleteVoice(voiceId).then((result) => {
          if (!result.deleted) {
            if (mountedRef.current) {
              void refreshVoiceStatuses();
              showPillToast({
                message:
                  typeof result.error === 'string' && result.error.length > 0
                    ? result.error
                    : '这个音色没能删除，请稍后再试',
                kind: 'poke',
              });
            }
            return;
          }
          const fallback = resolveVoiceDeletionFallback(activeBeforeDelete, voiceId);
          if (
            result.fallbackVoiceId === 'suqing' ||
            fallback !== activeBeforeDelete
          ) {
            // 不依赖事件到达顺序：无条件同步为默认音色并落库；
            // 偏好写回必须在 mountedRef 检查之前完成，删除后立即退出阅读器也不漏写。
            ttsVoiceIdRef.current = 'suqing';
            const driver = getMobileDatabase();
            if (driver !== null) {
              void setTtsPreferences(driver, { voiceId: 'suqing' }).catch(() => {
                // 偏好写入失败不阻断当前会话。
              });
            }
            if (mountedRef.current) {
              setTtsVoiceId('suqing');
              const deletedName = resolveVoiceSpec(voiceId).name;
              showPillToast({
                message: `已删除${deletedName}，已切回苏晴`,
                kind: 'poke',
              });
            }
          }
          if (!mountedRef.current) {
            return;
          }
          void refreshVoiceStatuses();
        });
      },
      [isPreview, refreshVoiceStatuses],
    );

    const handleVoiceRowPress = useCallback(
      (voiceId: TtsVoiceId): void => {
        if (isPreview) {
          return;
        }
        const spec = resolveVoiceSpec(voiceId);
        const status = ttsVoiceStatusesRef.current.find((item) => item.voiceId === voiceId);
        if (ttsDownloadingVoicesRef.current.has(voiceId) || status?.downloading === true) {
          return;
        }
        const installed = spec.isBundled ? true : status?.installed === true;
        if (!installed) {
          handleDownloadVoice(voiceId);
          return;
        }
        handleSelectVoice(voiceId);
      },
      [handleDownloadVoice, handleSelectVoice, isPreview],
    );

    /** 显式退出听书：先停播确认，再排空时长，最后彻底收起 UI。 */
    const handleExitTts = useCallback((): void => {
      if (isPreview) {
        return;
      }
      void (async () => {
        const stopped = await stopPlayback();
        if (!stopped) {
          const snap = await getTtsPlaybackSnapshot();
          if (
            snap !== null &&
            snap.bookId === session.bookId &&
            isActiveTtsState(snap.state)
          ) {
            // 原生仍在活跃播放本书：绝不让 UI 假退而原生继续出声。
            if (mountedRef.current) {
              showPillToast({ message: '退出听书没有成功，请稍后再试', kind: 'poke' });
            }
            return;
          }
        }
        await flushTtsListeningSeconds(true);
        clearTtsFollowIntent(session.bookId);
        if (scrollFollowTimerRef.current !== null) {
          clearTimeout(scrollFollowTimerRef.current);
          scrollFollowTimerRef.current = null;
        }
        scrollFollowRef.current = resumeTtsScrollFollow();
        ttsLastPagedNavKeyRef.current = '';
        ttsLastScrollParagraphRef.current = null;
        ttsLastSaveKeyRef.current = '';
        ttsBookIdRef.current = null;
        ttsHighlightRef.current = null;
        ttsStateRef.current = 'idle';
        ttsMiniBarVisibleRef.current = false;
        ttsActiveSessionIdRef.current = null;
        ttsSessionChapterIndexRef.current = null;
        ttsManualChapterDetachedRef.current = false;
        ttsSwitchingFromSessionRef.current = null;
        ttsPendingAttachChapterRef.current = null;
        ttsJumpOpSeqRef.current += 1;
        ttsSleepTimerRef.current = 'off';
        ttsSleepDeadlineMsRef.current = 0;
        if (mountedRef.current) {
          setTtsState('idle');
          setTtsMiniBarVisible(false);
          setTtsHighlight(null);
          setTtsFollowVisible(false);
          setTtsSessionChapterIndex(null);
          setTtsManualDetached(false);
          setTtsSleepTimerState('off');
          setTtsSleepRemainingMs(null);
          if (panelRef.current === 'tts') {
            updatePanel('none');
          }
        }
      })();
    }, [flushTtsListeningSeconds, isPreview, session.bookId, updatePanel]);

    /** 滚动模式浮标：恢复自动跟随并滚回当前朗读段。 */
    const handleResumeScrollFollow = useCallback((): void => {
      if (scrollFollowTimerRef.current !== null) {
        clearTimeout(scrollFollowTimerRef.current);
        scrollFollowTimerRef.current = null;
      }
      scrollFollowRef.current = resumeTtsScrollFollow();
      setTtsFollowVisible(false);
      const targetParagraph = ttsHighlightRef.current?.paragraphIndex ?? paragraphIndexRef.current;
      const targetSlot = resolveTtsScrollTargetSlot(paragraphItemsRef.current, targetParagraph);
      if (targetSlot !== null) {
        try {
          listRef.current?.scrollToIndex({ index: targetSlot, animated: true, viewPosition: 0.25 });
        } catch {
          // 未测量项由 onScrollToIndexFailed 兜底。
        }
      }
    }, []);

    // 挂载：读取听书偏好 / 音色安装态 / 播放快照（仅非查阅模式）。
    useEffect(() => {
      if (isPreview || ttsMountLoadedRef.current) {
        return undefined;
      }
      ttsMountLoadedRef.current = true;
      let cancelled = false;
      // 本本书存在活跃播放会话时，原生快照是权威来源，旧偏好不得覆盖会话态。
      let restoredActiveSnapshot = false;
      // 挂载自愈已把失效偏好改回默认音色：旧偏好读取结果不得再覆盖回去。
      let autoHealedVoice = false;
      // 挂载自愈：当前无活跃会话、偏好指向已失效 / 被删除的非默认音色时，自动回退默认音色并持久化。
      const healInvalidVoicePreference = (
        candidate: string,
        statuses: readonly TtsVoiceStatus[],
      ): void => {
        if (
          candidate === 'suqing' ||
          statuses.length === 0 ||
          isActiveTtsState(ttsStateRef.current)
        ) {
          return;
        }
        const wantedStatus = statuses.find((item) => item.voiceId === candidate);
        if (wantedStatus?.installed === true) {
          return;
        }
        autoHealedVoice = true;
        ttsVoiceIdRef.current = 'suqing';
        setTtsVoiceId('suqing');
        const voiceDriver = getMobileDatabase();
        if (voiceDriver !== null) {
          void setTtsPreferences(voiceDriver, { voiceId: 'suqing' }).catch(() => {
            // 偏好写入失败不阻断当前会话。
          });
        }
      };
      const driver = getMobileDatabase();
      if (driver !== null) {
        void getTtsPreferences(driver)
          .then((preferences) => {
            if (cancelled || !mountedRef.current || restoredActiveSnapshot || autoHealedVoice) {
              return;
            }
            // 睡眠定时是纯会话态：新开页面无活跃原生会话时默认 'off'，绝不从历史偏好恢复。
            ttsVoiceIdRef.current = preferences.voiceId;
            ttsSpeedRef.current = preferences.speed;
            setTtsVoiceId(preferences.voiceId);
            setTtsSpeed(preferences.speed);
            // 若音色状态先于偏好返回，也在这里补做一次失效偏好自愈（双序兜底）。
            healInvalidVoicePreference(preferences.voiceId, ttsVoiceStatusesRef.current);
          })
          .catch(() => {
            // 偏好读取失败沿用默认值。
          });
      }
      void getVoiceStatuses().then((statuses) => {
        if (cancelled || !mountedRef.current) {
          return;
        }
        ttsVoiceStatusesRef.current = statuses;
        setTtsVoiceStatuses(statuses);
        healInvalidVoicePreference(ttsVoiceIdRef.current, statuses);
      });
      void getTtsPlaybackSnapshot().then((snapshot) => {
        if (cancelled || !mountedRef.current) {
          return;
        }
        if (
          snapshot !== null &&
          typeof snapshot.playbackSessionId === 'number' &&
          ttsActiveSessionIdRef.current !== null &&
          snapshot.playbackSessionId < ttsActiveSessionIdRef.current
        ) {
          // 等待快照期间已收到更新会话事件：丢弃过期快照，绝不覆写新会话状态。
          return;
        }
        const restored = shouldRestoreFromTtsSnapshot({
          snapshot,
          bookId: session.bookId,
          chapters: chapters.map((item) => ({
            chapterIndex: item.chapterIndex,
            paragraphCount: item.paragraphCount,
          })),
        });
        if (restored === null || snapshot === null || !restored.isActiveSession) {
          return;
        }
        restoredActiveSnapshot = true;
        ttsBookIdRef.current = session.bookId;
        ttsMiniBarVisibleRef.current = true;
        setTtsMiniBarVisible(true);
        ttsStateRef.current = snapshot.state;
        setTtsState(snapshot.state);
        if (
          typeof snapshot.playbackSessionId === 'number' &&
          Number.isFinite(snapshot.playbackSessionId)
        ) {
          ttsActiveSessionIdRef.current = snapshot.playbackSessionId;
        }
        if (typeof snapshot.chapterIndex === 'number' && Number.isFinite(snapshot.chapterIndex)) {
          ttsSessionChapterIndexRef.current = Math.floor(snapshot.chapterIndex);
          setTtsSessionChapterIndex(Math.floor(snapshot.chapterIndex));
        }
        const restoredVoiceId = normalizeTtsVoiceId(snapshot.voiceId);
        ttsVoiceIdRef.current = restoredVoiceId;
        setTtsVoiceId(restoredVoiceId);
        const restoredSpeed = normalizeTtsSpeed(snapshot.speed);
        ttsSpeedRef.current = restoredSpeed;
        setTtsSpeed(restoredSpeed);
        const restoredSleepTimer = normalizeTtsSleepTimer(snapshot.sleepTimerMode);
        ttsSleepTimerRef.current = restoredSleepTimer;
        setTtsSleepTimerState(restoredSleepTimer);
        if (typeof snapshot.sleepTimerRemainingMs === 'number') {
          const restoredRemainingMs =
            snapshot.sleepTimerRemainingMs > 0 ? snapshot.sleepTimerRemainingMs : null;
          setTtsSleepRemainingMs(restoredRemainingMs);
          ttsSleepDeadlineMsRef.current =
            restoredRemainingMs !== null ? Date.now() + restoredRemainingMs : 0;
        } else {
          setTtsSleepRemainingMs(null);
          ttsSleepDeadlineMsRef.current = 0;
        }
        const detachedByIntent = isTtsFollowDetachedForBook(
          session.bookId,
          snapshot.playbackSessionId,
        );
        ttsManualChapterDetachedRef.current = detachedByIntent;
        setTtsManualDetached(detachedByIntent);
        if (detachedByIntent) {
          // 用户主动脱离跟随：只恢复播控状态，绝不移动阅读位置、不覆写进度。
          ttsHighlightRef.current = null;
          setTtsHighlight(null);
          setTtsFollowVisible(false);
          return;
        }
        const restoredHighlight: TtsActiveHighlight = {
          paragraphIndex: restored.paragraphIndex,
          utf16Start: snapshot.sentenceUtf16Start,
          utf16End: snapshot.sentenceUtf16End,
        };
        ttsHighlightRef.current = restoredHighlight;
        setTtsHighlight(restoredHighlight);
        const restoredChapter = chapters[restored.chapterSlot];
        chapterSlotRef.current = restored.chapterSlot;
        paragraphIndexRef.current = restored.paragraphIndex;
        localCharOffsetRef.current = restored.localCharOffset;
        localAnchorContentHashRef.current = restoredChapter?.contentHash ?? null;
        chapterRef.current = {
          paragraphCount: restoredChapter?.paragraphCount ?? 0,
          isLast: restored.chapterSlot >= chapters.length - 1,
        };
        setChapterSlot(restored.chapterSlot);
        setParagraphIndex(restored.paragraphIndex);
        if (isPagedTurnMode(effectiveTurnMode)) {
          navigationTokenRef.current += 1;
          setPagedNavigation({
            token: navigationTokenRef.current,
            chapterSlot: restored.chapterSlot,
            paragraphIndex: restored.paragraphIndex,
            localCharOffset: restored.localCharOffset,
            anchorContentHash: restoredChapter?.contentHash ?? null,
          });
        } else {
          restoreTargetRef.current = 0;
          restoredRef.current = true;
          requestAnimationFrame(() => {
            if (!mountedRef.current) {
              return;
            }
            const targetSlot = resolveTtsScrollTargetSlot(
              paragraphItemsRef.current,
              restored.paragraphIndex,
            );
            if (targetSlot !== null) {
              try {
                listRef.current?.scrollToIndex({
                  index: targetSlot,
                  animated: false,
                  viewPosition: 0,
                });
              } catch {
                // 未测量项由 onScrollToIndexFailed 兜底。
              }
            }
          });
        }
        void queueProgressSave();
      });
      return () => {
        cancelled = true;
      };
    }, [chapters, effectiveTurnMode, isPreview, queueProgressSave, session.bookId]);

    // 原生事件订阅（仅非查阅模式；卸载时全部释放）。
    useEffect(() => {
      if (isPreview) {
        return undefined;
      }
      const subscriptions: TtsEventSubscription[] = [];

      subscriptions.push(
        addTtsStateChangedListener((event) => {
          if (
            typeof event.playbackSessionId === 'number' &&
            Number.isFinite(event.playbackSessionId) &&
            ttsActiveSessionIdRef.current !== null &&
            event.playbackSessionId < ttsActiveSessionIdRef.current
          ) {
            // 过期会话的状态事件：直接丢弃，绝不倒退状态与进度。
            return;
          }
          if (
            ttsSwitchingFromSessionRef.current !== null &&
            isActiveTtsState(event.state) &&
            typeof event.playbackSessionId === 'number' &&
            Number.isFinite(event.playbackSessionId) &&
            event.playbackSessionId <= ttsSwitchingFromSessionRef.current
          ) {
            // 主动切听在途：旧会话残余活跃状态绝不覆盖乐观章名与状态。
            return;
          }
          ttsStateEventSeqRef.current += 1;
          const isOtherBook =
            typeof event.bookId === 'string' &&
            event.bookId.length > 0 &&
            event.bookId !== session.bookId;
          if (isOtherBook) {
            if (isActiveTtsState(event.state)) {
              // 另一本书接管播放：本阅读器听书态复位为非活跃，但绝不覆盖本书音色与语速偏好。
              ttsBookIdRef.current = event.bookId;
              ttsStateRef.current = 'idle';
              setTtsState('idle');
              ttsHighlightRef.current = null;
              setTtsHighlight(null);
              setTtsFollowVisible(false);
              ttsMiniBarVisibleRef.current = false;
              setTtsMiniBarVisible(false);
              ttsManualChapterDetachedRef.current = false;
              setTtsManualDetached(false);
              ttsSessionChapterIndexRef.current = null;
              setTtsSessionChapterIndex(null);
              ttsSleepTimerRef.current = 'off';
              setTtsSleepTimerState('off');
              setTtsSleepRemainingMs(null);
              ttsSleepDeadlineMsRef.current = 0;
            } else if (ttsBookIdRef.current === event.bookId) {
              // 另一本书停播 / 出错 / 归零：只清理归属，绝不污染本书 UI。
              ttsBookIdRef.current = null;
            }
            return;
          }
          if (
            typeof event.playbackSessionId === 'number' &&
            Number.isFinite(event.playbackSessionId) &&
            (ttsSwitchingFromSessionRef.current === null ||
              event.playbackSessionId > ttsSwitchingFromSessionRef.current) &&
            isActiveTtsState(event.state)
          ) {
            ttsSwitchingFromSessionRef.current = null;
            const confirmedStartState = event.state === 'playing' || event.state === 'paused';
            if (
              confirmedStartState &&
              ttsPendingAttachChapterRef.current !== null &&
              typeof event.chapterIndex === 'number' &&
              Math.floor(event.chapterIndex) === ttsPendingAttachChapterRef.current &&
              chapters[chapterSlotRef.current]?.chapterIndex === ttsPendingAttachChapterRef.current
            ) {
              // 新会话确认到达（原生已完成启动并进入 playing/paused，绝非准备态 loading）且用户仍在目标章：正式提交解除脱离。
              ttsPendingAttachChapterRef.current = null;
              if (scrollFollowTimerRef.current !== null) {
                clearTimeout(scrollFollowTimerRef.current);
                scrollFollowTimerRef.current = null;
              }
              scrollFollowRef.current = resumeTtsScrollFollow();
              ttsHighlightRef.current = null;
              setTtsHighlight(null);
              setTtsFollowVisible(false);
              ttsLastPagedNavKeyRef.current = '';
              ttsLastScrollParagraphRef.current = null;
              ttsLastSaveKeyRef.current = '';
              ttsManualChapterDetachedRef.current = false;
              setTtsManualDetached(false);
              markTtsFollowAttached(session.bookId, event.playbackSessionId);
            }
          }
          ttsStateRef.current = event.state;
          setTtsState(event.state);
          if (event.state === 'error') {
            ttsHighlightRef.current = null;
            setTtsHighlight(null);
            setTtsFollowVisible(false);
          }
          if (
            typeof event.playbackSessionId === 'number' &&
            Number.isFinite(event.playbackSessionId)
          ) {
            ttsActiveSessionIdRef.current = event.playbackSessionId;
          }
          if (typeof event.chapterIndex === 'number' && Number.isFinite(event.chapterIndex)) {
            const nextChapterIdx = Math.floor(event.chapterIndex);
            ttsSessionChapterIndexRef.current = nextChapterIdx;
            setTtsSessionChapterIndex((previous) =>
              previous === nextChapterIdx ? previous : nextChapterIdx,
            );
          }
          if (event.voiceId !== null && event.voiceId !== undefined) {
            const normalizedVoice = normalizeTtsVoiceId(event.voiceId);
            ttsVoiceIdRef.current = normalizedVoice;
            setTtsVoiceId(normalizedVoice);
          }
          if (typeof event.speed === 'number') {
            const normalizedSpeed = normalizeTtsSpeed(event.speed);
            ttsSpeedRef.current = normalizedSpeed;
            setTtsSpeed(normalizedSpeed);
          }
          if (event.sleepTimerMode !== null && event.sleepTimerMode !== undefined) {
            const normalizedSleepTimer = normalizeTtsSleepTimer(event.sleepTimerMode);
            ttsSleepTimerRef.current = normalizedSleepTimer;
            setTtsSleepTimerState(normalizedSleepTimer);
          }
          if (typeof event.sleepTimerRemainingMs === 'number') {
            const remainingMs =
              event.sleepTimerRemainingMs > 0 ? event.sleepTimerRemainingMs : null;
            setTtsSleepRemainingMs(remainingMs);
            ttsSleepDeadlineMsRef.current = remainingMs !== null ? Date.now() + remainingMs : 0;
          }
          if (typeof event.bookId === 'string' && event.bookId.length > 0) {
            ttsBookIdRef.current = event.bookId;
          }
          if (event.state === 'stopped' || event.state === 'idle') {
            ttsSwitchingFromSessionRef.current = null;
            ttsPendingAttachChapterRef.current = null;
            ttsJumpOpSeqRef.current += 1;
            const wasThisBook =
              ttsBookIdRef.current === session.bookId || event.bookId === session.bookId;
            ttsHighlightRef.current = null;
            setTtsHighlight(null);
            setTtsFollowVisible(false);
            ttsMiniBarVisibleRef.current = false;
            setTtsMiniBarVisible(false);
            ttsSessionChapterIndexRef.current = null;
            setTtsSessionChapterIndex(null);
            ttsManualChapterDetachedRef.current = false;
            setTtsManualDetached(false);
            ttsSleepTimerRef.current = 'off';
            setTtsSleepTimerState('off');
            if (scrollFollowTimerRef.current !== null) {
              clearTimeout(scrollFollowTimerRef.current);
              scrollFollowTimerRef.current = null;
            }
            scrollFollowRef.current = resumeTtsScrollFollow();
            ttsLastPagedNavKeyRef.current = '';
            ttsLastScrollParagraphRef.current = null;
            ttsLastSaveKeyRef.current = '';
            if (wasThisBook) {
              ttsBookIdRef.current = null;
              setTtsSleepRemainingMs(null);
              ttsSleepDeadlineMsRef.current = 0;
              void flushTtsListeningSeconds(true);
              clearTtsFollowIntent(session.bookId);
            } else if (ttsBookIdRef.current === null) {
              setTtsSleepRemainingMs(null);
              ttsSleepDeadlineMsRef.current = 0;
            }
            return;
          }
          if (event.bookId === session.bookId) {
            ttsMiniBarVisibleRef.current = true;
            setTtsMiniBarVisible(true);
            if (event.state === 'paused') {
              void flushTtsListeningSeconds();
            }
            return;
          }
        }),
      );

      subscriptions.push(
        addTtsProgressListener((event) => {
          if (event.bookId !== session.bookId) {
            return;
          }
          if (
            ttsSwitchingFromSessionRef.current !== null &&
            (typeof event.playbackSessionId !== 'number' ||
              !Number.isFinite(event.playbackSessionId) ||
              event.playbackSessionId <= ttsSwitchingFromSessionRef.current)
          ) {
            // 主动切听在途：拒绝旧会话残余进度更新章名、回拉页面或覆盖进度。
            return;
          }
          if (ttsSwitchingFromSessionRef.current !== null) {
            // 已收到新会话进度：解除切听屏蔽。
            ttsSwitchingFromSessionRef.current = null;
          }
          if (
            typeof event.playbackSessionId === 'number' &&
            ttsActiveSessionIdRef.current !== null &&
            event.playbackSessionId < ttsActiveSessionIdRef.current
          ) {
            // 过期会话事件：直接丢弃，绝不倒退进度。
            return;
          }
          if (
            typeof event.playbackSessionId === 'number' &&
            Number.isFinite(event.playbackSessionId) &&
            ttsActiveSessionIdRef.current !== event.playbackSessionId
          ) {
            ttsActiveSessionIdRef.current = event.playbackSessionId;
          }
          ttsSessionChapterIndexRef.current = event.chapterIndex;
          setTtsSessionChapterIndex((previous) =>
            previous === event.chapterIndex ? previous : event.chapterIndex,
          );
          if (ttsManualChapterDetachedRef.current) {
            // 手动脱离态硬守卫：哪怕后台推进到当前停留的章，也绝不静默拉回或覆写进度。
            return;
          }
          const highlight: TtsActiveHighlight = {
            paragraphIndex: event.paragraphIndex,
            utf16Start: event.sentenceUtf16Start,
            utf16End: event.sentenceUtf16End,
          };
          ttsHighlightRef.current = highlight;
          setTtsHighlight(highlight);
          const pagedMode = isPagedTurnMode(effectiveTurnMode);
          if (!pagedMode && isTtsScrollFollowPaused(scrollFollowRef.current, Date.now())) {
            // 滚动模式 6 秒防劫持暂停窗口内：仅更新高亮，不覆写段落位置、不触发落库。
            return;
          }
          const slot = resolveChapterSlotIndex(chapters, event.chapterIndex);
          const chapter = chapters[slot];
          if (chapter === undefined) {
            return;
          }
          chapterSlotRef.current = slot;
          paragraphIndexRef.current = event.paragraphIndex;
          localCharOffsetRef.current = event.sentenceUtf16Start;
          localAnchorContentHashRef.current = chapter.contentHash;
          chapterRef.current = {
            paragraphCount: chapter.paragraphCount,
            isLast: slot >= chapters.length - 1,
          };
          setChapterSlot((previous) => (previous === slot ? previous : slot));
          setParagraphIndex((previous) =>
            previous === event.paragraphIndex ? previous : event.paragraphIndex,
          );
          const saveKey = `${slot}:${event.paragraphIndex}:${event.sentenceIndex}`;
          if (ttsLastSaveKeyRef.current !== saveKey) {
            ttsLastSaveKeyRef.current = saveKey;
            void queueProgressSave();
          }
          if (pagedMode) {
            // 分页自动翻页用词级发声位置，保证跨页长句读到后半句也能自动翻页；
            // 高亮仍保持整句 [sentenceUtf16Start, sentenceUtf16End) 区间。
            const navOffset =
              typeof event.wordUtf16Start === 'number' && Number.isFinite(event.wordUtf16Start)
                ? event.wordUtf16Start
                : event.sentenceUtf16Start;
            const target = {
              chapterSlot: slot,
              paragraphIndex: event.paragraphIndex,
              utf16Start: navOffset,
            };
            const pagedNavKey = `${slot}:${event.paragraphIndex}:${navOffset}`;
            if (
              !isTargetInPagedRange(pagedPageInfoRef.current, target) &&
              ttsLastPagedNavKeyRef.current !== pagedNavKey
            ) {
              ttsLastPagedNavKeyRef.current = pagedNavKey;
              navigationTokenRef.current += 1;
              setPagedNavigation({
                token: navigationTokenRef.current,
                chapterSlot: slot,
                paragraphIndex: event.paragraphIndex,
                localCharOffset: navOffset,
                anchorContentHash: chapter.contentHash,
              });
            }
            return;
          }
          if (ttsLastScrollParagraphRef.current !== event.paragraphIndex) {
            ttsLastScrollParagraphRef.current = event.paragraphIndex;
            const targetSlot = resolveTtsScrollTargetSlot(
              paragraphItemsRef.current,
              event.paragraphIndex,
            );
            if (targetSlot !== null) {
              try {
                listRef.current?.scrollToIndex({
                  index: targetSlot,
                  animated: true,
                  viewPosition: 0.25,
                });
              } catch {
                // 未测量项由 onScrollToIndexFailed 兜底。
              }
            }
          }
        }),
      );

      subscriptions.push(
        addTtsChapterCompletedListener((event) => {
          if (event.bookId !== session.bookId) {
            return;
          }
          if (closedRef.current) {
            // 阅读器正在退出：章尾续播完全让给应用根 useBackgroundTts。
            return;
          }
          if (
            typeof event.playbackSessionId === 'number' &&
            ttsActiveSessionIdRef.current !== null &&
            event.playbackSessionId < ttsActiveSessionIdRef.current
          ) {
            // 过期会话的章尾事件：丢弃，绝不触发续播。
            return;
          }
          void flushTtsListeningSeconds();
          const completedSlot = resolveChapterSlotIndex(chapters, event.chapterIndex);
          if (chapters[completedSlot]?.chapterIndex !== event.chapterIndex) {
            // 精确章号校验失败（书目已变更 / 稀疏章号不匹配）：绝不跳错章。
            return;
          }
          const nextSlot = resolveNextChapterSlotForTts(
            completedSlot,
            chapters.length,
            event.stoppedBySleepTimer,
          );
          if (nextSlot === null) {
            ttsHighlightRef.current = null;
            setTtsHighlight(null);
            setTtsFollowVisible(false);
            if (!event.stoppedBySleepTimer) {
              // 定时停止由 sleepTimerFinished 事件作为唯一提示源，绝不重复弹 Toast。
              showPillToast({ message: '全书已朗读完毕', kind: 'poke' });
              if (ttsBookIdRef.current === session.bookId) {
                if (
                  ttsBookIdRef.current === session.bookId &&
                  typeof event.playbackSessionId === 'number' &&
                  Number.isFinite(event.playbackSessionId) &&
                  event.playbackSessionId > 0
                ) {
                  // 末章自然播完：按会话号 + 章号 + 宽限态条件收尾，绝不误停并发刚启动的新会话。
                  void stopTtsIfChapterEndGrace(event.playbackSessionId, event.chapterIndex);
                }
              }
            }
            return;
          }
          const nextChapter = chapters[nextSlot];
          if (nextChapter === undefined) {
            return;
          }
          // 用户手动切到别的章 / 滚动防劫持暂停窗口内：续播照常后台进行，但绝不切页、不写进度、不解除脱离态。
          const keepUserView =
            ttsManualChapterDetachedRef.current ||
            (!isPagedTurnMode(effectiveTurnMode) &&
              isTtsScrollFollowPaused(scrollFollowRef.current, Date.now()));
          void (async () => {
            // 先原子续播（携带来源会话号与来源章号），原生确认成功后才切页 / 写进度；
            // 被拒（定时到期 / 重复章尾事件 / 并发认领失败）时静默返回，不误报启动失败。
            const started = await startTtsForCurrentChapter({
              isChapterContinuation: true,
              chapterSlotOverride: nextSlot,
              expectedPlaybackSessionId: event.playbackSessionId,
              expectedSourceChapterIndex: event.chapterIndex,
              keepDetached: keepUserView,
            });
            if (!started) {
              return;
            }
            ttsSessionChapterIndexRef.current = nextChapter.chapterIndex;
            if (mountedRef.current) {
              setTtsSessionChapterIndex(nextChapter.chapterIndex);
            }
            if (
              keepUserView ||
              ttsManualChapterDetachedRef.current ||
              (!isPagedTurnMode(effectiveTurnMode) &&
                isTtsScrollFollowPaused(scrollFollowRef.current, Date.now()))
            ) {
              if (ttsManualChapterDetachedRef.current) {
                inheritTtsFollowIntentSession(
                  session.bookId,
                  event.playbackSessionId ?? 0,
                  null,
                );
              }
              return;
            }
            clearScrollRestore();
            chapterSlotRef.current = nextSlot;
            paragraphIndexRef.current = 0;
            offsetRef.current = 0;
            restoreTargetRef.current = 0;
            restoredRef.current = true;
            reachedEndRef.current = false;
            localCharOffsetRef.current = 0;
            localAnchorContentHashRef.current = nextChapter.contentHash;
            pagedPageInfoRef.current = null;
            ttsLastPagedNavKeyRef.current = '';
            ttsLastScrollParagraphRef.current = null;
            chapterRef.current = {
              paragraphCount: nextChapter.paragraphCount,
              isLast: nextSlot >= chapters.length - 1,
            };
            void queueProgressSave();
            if (mountedRef.current && !closedRef.current) {
              setChapterSlot(nextSlot);
              setParagraphIndex(0);
              if (isPagedTurnMode(effectiveTurnMode)) {
                navigationTokenRef.current += 1;
                setPagedNavigation({
                  token: navigationTokenRef.current,
                  chapterSlot: nextSlot,
                  paragraphIndex: 0,
                  localCharOffset: 0,
                  anchorContentHash: nextChapter.contentHash,
                });
              }
            }
          })();
        }),
      );

      subscriptions.push(
        addTtsVoiceDownloadProgressListener((event) => {
          const rawPercent =
            event.totalBytes > 0
              ? (event.downloadedBytes / event.totalBytes) * 100
              : event.progress <= 1
                ? event.progress * 100
                : event.progress;
          const percent = Number.isFinite(rawPercent)
            ? Math.max(0, Math.min(100, Math.round(rawPercent)))
            : 0;
          const status = typeof event.status === 'string' ? event.status.toLowerCase() : '';
          if (status === 'failed' || status === 'error') {
            applyDownloadState(event.voiceId, {
              downloading: false,
              percent,
              error: 'download_failed',
            });
            void refreshVoiceStatuses();
            return;
          }
          if (status === 'cancelled' || status === 'canceled') {
            applyDownloadState(event.voiceId, { downloading: false, percent: 0, error: null });
            void refreshVoiceStatuses();
            return;
          }
          if (
            status === 'done' ||
            status === 'installed' ||
            status === 'success' ||
            status === 'completed'
          ) {
            applyDownloadState(event.voiceId, { downloading: false, percent: 100, error: null });
            void refreshVoiceStatuses();
            return;
          }
          applyDownloadState(event.voiceId, { downloading: true, percent, error: null });
        }),
      );

      subscriptions.push(
        addTtsSleepTimerFinishedListener((event) => {
          if (
            event.bookId !== null &&
            event.bookId !== undefined &&
            event.bookId !== session.bookId
          ) {
            return;
          }
          if (
            typeof event.playbackSessionId === 'number' &&
            Number.isFinite(event.playbackSessionId) &&
            ttsActiveSessionIdRef.current !== null &&
            event.playbackSessionId < ttsActiveSessionIdRef.current
          ) {
            // 过期会话的定时结束事件：直接丢弃，绝不清掉新会话的定时状态。
            return;
          }
          ttsSleepDeadlineMsRef.current = 0;
          ttsSleepTimerRef.current = 'off';
          setTtsSleepTimerState('off');
          setTtsSleepRemainingMs(null);
          const message =
            event.mode === 'end_of_chapter' ? '本章已播完，听书已结束' : '定时听书已暂停';
          showPillToast({ message, kind: 'poke' });
        }),
      );

      subscriptions.push(
        addTtsErrorListener((event) => {
          if (
            event.bookId !== null &&
            event.bookId !== undefined &&
            event.bookId !== session.bookId
          ) {
            return;
          }
          if (
            typeof event.playbackSessionId === 'number' &&
            Number.isFinite(event.playbackSessionId) &&
            ttsActiveSessionIdRef.current !== null &&
            event.playbackSessionId < ttsActiveSessionIdRef.current
          ) {
            // 过期会话的错误事件：直接丢弃，绝不把旧会话报错误弹给新会话。
            return;
          }
          ttsErrorEventSeqRef.current += 1;
          showPillToast({
            message: event.message.length > 0 ? event.message : '离线朗读遇到一点问题，请重试',
            kind: 'poke',
          });
        }),
      );

      return () => {
        for (const subscription of subscriptions) {
          subscription.remove();
        }
      };
    }, [
      applyDownloadState,
      chapters,
      clearScrollRestore,
      effectiveTurnMode,
      flushTtsListeningSeconds,
      isPreview,
      queueProgressSave,
      refreshVoiceStatuses,
      session.bookId,
      startTtsForCurrentChapter,
    ]);

    // 每 15 秒定期排空本本书的收听秒数（避免长时间前台听书攒太多）。
    useEffect(() => {
      if (isPreview) {
        return undefined;
      }
      const interval = setInterval(() => {
        void flushTtsListeningSeconds();
      }, 15000);
      return () => {
        clearInterval(interval);
      };
    }, [flushTtsListeningSeconds, isPreview]);

    // 定时关闭剩余时间：每 10 秒按截止时刻刷新，保证面板显示真实倒计时。
    const ttsSleepCountdownActive =
      !isPreview && ttsSleepRemainingMs !== null && ttsSleepRemainingMs > 0;
    useEffect(() => {
      if (!ttsSleepCountdownActive) {
        return undefined;
      }
      const interval = setInterval(() => {
        if (ttsSleepDeadlineMsRef.current <= 0) {
          return;
        }
        const remainingMs = Math.max(0, ttsSleepDeadlineMsRef.current - Date.now());
        setTtsSleepRemainingMs(remainingMs > 0 ? remainingMs : null);
      }, 10000);
      return () => {
        clearInterval(interval);
      };
    }, [ttsSleepCountdownActive]);

    useEffect(() => {
      const subscription = AppState.addEventListener('change', (next: AppStateStatus) => {
        if (next === 'active') {
          setAppActive(true);
          void flushTtsListeningSeconds();
          return;
        }
        // 切后台 / 失焦：立刻停止计时并把已攒秒数与阅读进度 flush 落库。
        setAppActive(false);
        void flushTtsListeningSeconds();
        void flushSeconds();
        void queueProgressSave();
      });
      return () => {
        subscription.remove();
      };
    }, [flushSeconds, flushTtsListeningSeconds, queueProgressSave]);

    /* ---------------- 卸载清理 ---------------- */
    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        clearReaderExitingForTts(session.bookId);
        cancelAnimation(departingOpacity);
        if (scrollTimerRef.current !== null) {
          clearTimeout(scrollTimerRef.current);
          scrollTimerRef.current = null;
        }
        if (crossfadeTimerRef.current !== null) {
          clearTimeout(crossfadeTimerRef.current);
          crossfadeTimerRef.current = null;
        }
        if (scrollFollowTimerRef.current !== null) {
          clearTimeout(scrollFollowTimerRef.current);
          scrollFollowTimerRef.current = null;
        }
        clearScrollRestore();
        // 组件被宿主直接卸载（未走 requestExit）时兜底 flush 一次，绝不丢已攒秒数。
        void flushSecondsRef.current();
        if (ttsBookIdRef.current === session.bookId) {
          void flushTtsListeningSecondsRef.current(true);
        }
      };
    }, [clearScrollRestore, departingOpacity, session.bookId]);

    /* ---------------- 越界守卫：章节数据变化时钳制 ---------------- */
    useEffect(() => {
      const clamped = clampChapterIndex(chapterSlotRef.current, chapters.length);
      if (clamped !== chapterSlotRef.current) {
        clearScrollRestore();
        chapterSlotRef.current = clamped;
        setChapterSlot(clamped);
        paragraphIndexRef.current = 0;
        restoreTargetRef.current = 0;
        restoredRef.current = true;
        setParagraphIndex(0);
      }
    }, [chapters.length, clearScrollRestore]);

    /* ---------------- 首帧：保存落点（目录点击立即推进 resume） ---------------- */
    const didInitialSaveRef = useRef(false);
    useEffect(() => {
      if (didInitialSaveRef.current) {
        return;
      }
      didInitialSaveRef.current = true;
      void queueProgressSave();
    }, [queueProgressSave]);

    /* ---------------- 前台秒数 tick（含跨零点自然日分桶） ---------------- */
    // 本本书正在前台朗读时：前台 1 秒 tick 暂停累加，改由后台原生听书秒数统一入账，
    // 避免同一秒被前台计时器与听书计时器重复记两次；暂停听书后自动恢复前台 tick。
    const ttsForegroundPlaying = !isPreview && ttsMiniBarVisible && ttsState === 'playing';
    useEffect(() => {
      if (mode !== 'reading' || !appActive || paused || ttsForegroundPlaying) {
        return undefined;
      }
      let lastTick = Date.now();
      const interval = setInterval(() => {
        const now = Date.now();
        const elapsed = Math.round((now - lastTick) / 1000);
        if (elapsed < 1) {
          return;
        }
        lastTick += elapsed * 1000;
        const state = secondsRef.current;
        // 跨零点（熬夜读过 00:00）：切到新自然日桶，今天的累计 / 领奖状态重新对齐。
        const today = formatDeviceLocalDate(new Date(now));
        if (shouldRolloverReadingDate(state.activeDate, today)) {
          state.activeDate = today;
          state.known = 0;
          state.rewarded = false;
          const driver = getMobileDatabase();
          if (driver !== null) {
            void readDailyReadingState(driver, today)
              .then((daily) => {
                // 对齐期间又跨了一天：丢弃过期回包。
                if (state.activeDate !== today) {
                  return;
                }
                state.known = daily.activeSeconds;
                state.rewarded = daily.rewardClientEventId !== null;
              })
              .catch(() => {
                // 读不到就按 0 起算；写库时服务层仍会读真实累计。
              });
          }
        }
        state.pendingByDate.set(today, (state.pendingByDate.get(today) ?? 0) + elapsed);
        // 领奖前：跨过 180 秒门槛的那一秒立即 flush；已领奖：回到 5 秒批处理，绝不每秒写库。
        if (
          shouldFlushReadingSeconds({
            pending: state.pendingByDate.get(state.activeDate) ?? 0,
            known: state.known,
            rewarded: state.rewarded,
          })
        ) {
          void flushSeconds();
        }
      }, 1000);
      return () => {
        clearInterval(interval);
      };
    }, [appActive, flushSeconds, mode, paused, ttsForegroundPlaying]);

    /* ---------------- 被上层覆盖层遮住：暂停计时并立刻落盘已攒秒数 ---------------- */
    useEffect(() => {
      if (!paused) {
        return;
      }
      // 进入暂停瞬间 flush 一次：这段时间不该再算阅读，但已攒的秒数必须落盘。
      void flushSecondsRef.current();
    }, [paused]);

    /* ---------------- 退出 ---------------- */
    const requestExit = useCallback(() => {
      if (closedRef.current) {
        return;
      }
      closedRef.current = true;
      // 同步登记退出保存屏障：章尾续播等它完成再写新章进度，避免旧章保存晚到倒写。
      const exitSaveGate: { resolve: (() => void) | null } = { resolve: null };
      const exitSaveBarrier = new Promise<void>((resolve) => {
        exitSaveGate.resolve = resolve;
      });
      markReaderExitingForTts(session.bookId, exitSaveBarrier);
      // 退出即取消在飞伴读请求（不等待网络），随后再排空进度写入。
      companionAbortRef.current?.abort();
      companionAbortRef.current = null;
      companionRequestIdRef.current += 1;
      if (scrollTimerRef.current !== null) {
        clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      void (async () => {
        try {
          await flushTtsListeningSeconds();
          await flushSeconds();
          await queueProgressSave();
          // 等队列里所有写入收尾，绝不丢最后一次滚动偏移。
          await progressQueueRef.current;
          if (mountedRef.current) {
            onClose();
          }
        } finally {
          exitSaveGate.resolve?.();
          if (!mountedRef.current) {
            clearReaderExitingForTts(session.bookId);
          }
        }
      })();
    }, [flushSeconds, flushTtsListeningSeconds, onClose, queueProgressSave, session.bookId]);

    /** 收起内部面板（供宿主返回键使用）；没有面板时返回 false。 */
    const closePanel = useCallback((): boolean => {
      if (panel === 'none') {
        return false;
      }
      if (panel === 'ai_companion') {
        // 伴读抽屉是第 1 优先级：先取消在飞请求再收起，绝不直接退出阅读器。
        closeCompanion();
        return true;
      }
      updatePanel('none');
      return true;
    }, [closeCompanion, panel, updatePanel]);

    /** 设置页热同步正文字体：只经现有控制器加载并更新内存态，避免重建控制器闪回系统字。 */
    const syncBodyFont = useCallback(
      (family: ReaderFontFamily): Promise<ReaderFontApplyResult> => {
        const controller = bodyFontController.current;
        if (controller === null) {
          // 关闭瞬间已无活跃字体控制器：不算加载失败，绝不回滚已保存偏好。
          return Promise.resolve('applied');
        }
        return controller.applyExternalFamily(family);
      },
      [],
    );

    useImperativeHandle(
      ref,
      () => ({ requestExit, closePanel, syncBodyFont }),
      [closePanel, requestExit, syncBodyFont],
    );

    /* ---------------- 章节切换（按数组槽位） ---------------- */
    const goToChapter = useCallback(
      (nextSlot: number) => {
        const clamped = clampChapterIndex(nextSlot, chapters.length);
        if (clamped === chapterSlotRef.current) {
          return;
        }
        const targetChapterIndex = chapters[clamped]?.chapterIndex ?? clamped;
        // 手动切章防拉回：切到非朗读章则防拉回；切回朗读章则解除。
        syncTtsChapterDetachRef.current(targetChapterIndex);
        // 先落盘旧章与偏移，再把续读位置推到新章首。
        void queueProgressSave();
        clearScrollRestore();
        paragraphMetricsRef.current.clear();
        headerLayoutRef.current = { y: 0, height: 0 };
        chapterSlotRef.current = clamped;
        paragraphIndexRef.current = 0;
        offsetRef.current = 0;
        restoreTargetRef.current = 0;
        restoredRef.current = true;
        reachedEndRef.current = false;
        localCharOffsetRef.current = 0;
        localAnchorContentHashRef.current = null;
        pagedPageInfoRef.current = null;
        // 同步更新章节快照，保证紧随其后的落库使用的是新章段数（不等 effect 下一帧）。
        chapterRef.current = {
          paragraphCount: chapters[clamped]?.paragraphCount ?? 0,
          isLast: clamped >= chapters.length - 1,
        };
        // 分页模式下同步递增导航 token：PagedReaderView 经 mapAnchorToPageIndex 落到新章首。
        if (isPagedTurnMode(effectiveTurnMode)) {
          navigationTokenRef.current += 1;
          setPagedNavigation({
            token: navigationTokenRef.current,
            chapterSlot: clamped,
            paragraphIndex: 0,
            localCharOffset: 0,
            anchorContentHash: null,
          });
        }
        setChapterSlot(clamped);
        setParagraphIndex(0);
        setPanel('none');
        setConfirmReset(false);
        // 换章由下方 `chapterSlot` effect 统一取消在飞伴读请求并清空伴读态。
        onPanelChange?.(false);
        void queueProgressSave();
      },
      [chapters, clearScrollRestore, effectiveTurnMode, onPanelChange, queueProgressSave],
    );

    /** 脱离态快捷操作：先读快照再一次性落位回到正在朗读的章节，取消过期滚动回调。 */
    const handleJumpToTtsPlayingChapter = useCallback((): void => {
      if (isPreview) {
        return;
      }
      const jumpOpSeq = (ttsJumpOpSeqRef.current += 1);
      updatePanel('none');
      void getTtsPlaybackSnapshot().then((snapshot) => {
        if (!mountedRef.current || closedRef.current || jumpOpSeq !== ttsJumpOpSeqRef.current) {
          return;
        }
        if (snapshot !== null && snapshot.bookId === session.bookId) {
          if (
            typeof snapshot.playbackSessionId === 'number' &&
            Number.isFinite(snapshot.playbackSessionId) &&
            ttsActiveSessionIdRef.current !== null &&
            snapshot.playbackSessionId < ttsActiveSessionIdRef.current
          ) {
            // 过期快照：绝不把阅读位置拉回旧会话章节。
            return;
          }
          const restored = resolveRestoredTtsPosition(chapters, snapshot);
          const restoredChapter = restored !== null ? chapters[restored.chapterSlot] : undefined;
          if (restored !== null && restored.isActiveSession && restoredChapter !== undefined) {
            const snapshotSessionId =
              typeof snapshot.playbackSessionId === 'number' &&
              Number.isFinite(snapshot.playbackSessionId)
                ? snapshot.playbackSessionId
                : null;
            if (snapshotSessionId !== null) {
              ttsActiveSessionIdRef.current = snapshotSessionId;
            }
            ttsSessionChapterIndexRef.current = restoredChapter.chapterIndex;
            setTtsSessionChapterIndex(restoredChapter.chapterIndex);
            if (scrollFollowTimerRef.current !== null) {
              clearTimeout(scrollFollowTimerRef.current);
              scrollFollowTimerRef.current = null;
            }
            scrollFollowRef.current = resumeTtsScrollFollow();
            setTtsFollowVisible(false);
            ttsLastPagedNavKeyRef.current = '';
            ttsLastScrollParagraphRef.current = null;
            ttsLastSaveKeyRef.current = '';
            ttsManualChapterDetachedRef.current = false;
            setTtsManualDetached(false);
            markTtsFollowAttached(
              session.bookId,
              snapshotSessionId ?? ttsActiveSessionIdRef.current,
            );
            clearScrollRestore();
            chapterSlotRef.current = restored.chapterSlot;
            paragraphIndexRef.current = restored.paragraphIndex;
            offsetRef.current = 0;
            restoreTargetRef.current = 0;
            restoredRef.current = true;
            reachedEndRef.current = false;
            localCharOffsetRef.current = restored.localCharOffset;
            localAnchorContentHashRef.current = restoredChapter.contentHash;
            chapterRef.current = {
              paragraphCount: restoredChapter.paragraphCount,
              isLast: restored.chapterSlot >= chapters.length - 1,
            };
            setChapterSlot(restored.chapterSlot);
            setParagraphIndex(restored.paragraphIndex);
            if (snapshot.sentenceUtf16End > snapshot.sentenceUtf16Start) {
              const restoredHighlight: TtsActiveHighlight = {
                paragraphIndex: restored.paragraphIndex,
                utf16Start: snapshot.sentenceUtf16Start,
                utf16End: snapshot.sentenceUtf16End,
              };
              ttsHighlightRef.current = restoredHighlight;
              setTtsHighlight(restoredHighlight);
            }
            if (isPagedTurnMode(effectiveTurnMode)) {
              navigationTokenRef.current += 1;
              setPagedNavigation({
                token: navigationTokenRef.current,
                chapterSlot: restored.chapterSlot,
                paragraphIndex: restored.paragraphIndex,
                localCharOffset: restored.localCharOffset,
                anchorContentHash: restoredChapter.contentHash,
              });
            } else {
              const targetChapterSlot = restored.chapterSlot;
              const targetParagraphIndex = restored.paragraphIndex;
              requestAnimationFrame(() => {
                if (
                  !mountedRef.current ||
                  closedRef.current ||
                  jumpOpSeq !== ttsJumpOpSeqRef.current ||
                  ttsManualChapterDetachedRef.current ||
                  chapterSlotRef.current !== targetChapterSlot
                ) {
                  return;
                }
                const targetSlot = resolveTtsScrollTargetSlot(
                  paragraphItemsRef.current,
                  targetParagraphIndex,
                );
                if (targetSlot !== null) {
                  try {
                    listRef.current?.scrollToIndex({
                      index: targetSlot,
                      animated: false,
                      viewPosition: 0,
                    });
                  } catch {
                    // 未测量项由 onScrollToIndexFailed 兜底。
                  }
                }
              });
            }
            void queueProgressSave();
            return;
          }
        }
        // 快照不可用 / 非活跃：仅当本书本地仍有活跃会话章号时走明确降级。
        if (!isActiveTtsState(ttsStateRef.current) || ttsBookIdRef.current !== session.bookId) {
          return;
        }
        const playingChapterIndex = ttsSessionChapterIndexRef.current;
        if (playingChapterIndex === null) {
          return;
        }
        ttsManualChapterDetachedRef.current = false;
        setTtsManualDetached(false);
        markTtsFollowAttached(
          session.bookId,
          ttsStateRef.current === 'loading' ? null : ttsActiveSessionIdRef.current,
        );
        const playingSlot = resolveChapterSlotIndex(chapters, playingChapterIndex);
        if (
          chapters[playingSlot]?.chapterIndex === playingChapterIndex &&
          playingSlot !== chapterSlotRef.current
        ) {
          goToChapter(playingSlot);
        }
      });
    }, [
      chapters,
      clearScrollRestore,
      effectiveTurnMode,
      goToChapter,
      isPreview,
      queueProgressSave,
      session.bookId,
      updatePanel,
    ]);

    /** 脱离态快捷操作：改从当前正在阅读的章节开始朗读。 */
    const handleStartTtsFromCurrentChapter = useCallback((): void => {
      if (isPreview) {
        return;
      }
      updatePanel('none');
      void startTtsForCurrentChapter();
    }, [isPreview, startTtsForCurrentChapter, updatePanel]);

    /** 目录点击：切章（目录项下标即数组槽位）并收起面板。 */
    const handleTocSelect = useCallback(
      (slot: number) => {
        goToChapter(slot);
      },
      [goToChapter],
    );

    /* ---------------- AI 伴读：切章 / 关闭时清空 ---------------- */
    useEffect(() => {
      setCompanionTarget(null);
      setCompanionOutcome(null);
      setCompanionQuestion('');
      setCompanionSaved(false);
      setCompanionAsking(false);
      companionAbortRef.current?.abort();
      companionAbortRef.current = null;
      companionRequestIdRef.current += 1;
    }, [chapterSlot]);

    /* ---------------- 字号 ---------------- */
    const changeFontSize = useCallback((next: number) => {
      setFontSize((previous) => {
        const clamped = clampReaderFontSize(next);
        if (clamped === previous) {
          return previous;
        }
        const driver = getMobileDatabase();
        if (driver !== null) {
          void saveReaderPreferences(driver, { fontSize: clamped }).catch(() => {
            // 偏好写入失败不阻断当前会话。
          });
        }
        return clamped;
      });
    }, []);

    /**
     * 切字号：分页模式冻结当前页首切片并递增导航 token（重排后精准落回
     * 同一页，绝不把 chapterSlot / paragraphIndex 重置到 0）；滚动模式按
     * 段落索引回锚并汇入进度漏斗。首次挂载跳过（首帧恢复负责落点）。
     */
    const fontSizeChangeReadyRef = useRef(false);
    const lastFontSizeRef = useRef(fontSize);
    useEffect(() => {
      if (!fontSizeChangeReadyRef.current) {
        fontSizeChangeReadyRef.current = true;
        lastFontSizeRef.current = fontSize;
        return;
      }
      // 仅真实字号变化才重排；翻页方式在 slide ↔ curl 间切换不触发重映射。
      if (lastFontSizeRef.current === fontSize) {
        return;
      }
      lastFontSizeRef.current = fontSize;
      if (isPagedTurnMode(turnModeRef.current)) {
        remapPagedForTypography();
        return;
      }
      void queueProgressSave();
    }, [fontSize, remapPagedForTypography, queueProgressSave]);

    /** 字号变化后把当前可见段重新锚到顶部，避免用户丢失位置（仅滚动模式）。 */
    const fontAnchorReadyRef = useRef(false);
    useEffect(() => {
      if (!fontAnchorReadyRef.current) {
        // 首次挂载由 tryRestoreScroll 负责落点，这里跳过，避免与首帧恢复竞争。
        fontAnchorReadyRef.current = true;
        return undefined;
      }
      if (isPagedTurnMode(turnModeRef.current)) {
        // 分页模式由 PagedReaderView 内部按导航锚点重排落页，不操作 FlatList。
        return undefined;
      }
      const index = paragraphIndexRef.current;
      if (index <= 0) {
        return undefined;
      }
      // 字号改变会重排正文：等下一帧再按段落索引锚回顶部。
      const handle = requestAnimationFrame(() => {
        try {
          const slot = findScrollSlotForParagraphIndex(
            paragraphItemsRef.current,
            paragraphIndexRef.current,
          );
          // slot === 0 表示已在章首可见段：保留顶部章标题不被滚出屏幕。
          if (slot <= 0) {
            return;
          }
          listRef.current?.scrollToIndex({ index: slot, animated: false, viewPosition: 0 });
        } catch {
          // 未测量项由 onScrollToIndexFailed 兜底。
        }
      });
      return () => {
        cancelAnimationFrame(handle);
      };
    }, [fontSize]);

    /* ---------------- 从头重读（M-12：串进同一条进度队列） ---------------- */
    const handleResetProgress = useCallback(() => {
      // 只读查阅层绝不提供重置入口；这里再兜一层，防止未来接线误开。
      if (modeRef.current === 'evidence_preview') {
        return;
      }
      const driver = getMobileDatabase();
      if (driver === null) {
        showPillToast({ message: '本地书房还没准备好，稍后再试一次', kind: 'poke' });
        return;
      }
      setConfirmReset(false);
      // 同步清理滚动节流：reset 之后绝不允许旧滚动快照再被排队。
      if (scrollTimerRef.current !== null) {
        clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      // reset 与进度保存串进同一条队列：队列保证 reset 之前的快照都带旧 epoch、
      // reset 之后的快照才带新 epoch，交错写入无从发生。
      progressQueueRef.current = progressQueueRef.current.then(async () => {
        let resetResult: { readonly resetEpoch: number };
        try {
          resetResult = await resetReaderProgress(driver, {
            bookId: session.bookId,
            localDate: formatDeviceLocalDate(),
            nowMs: Date.now(),
          });
        } catch {
          showPillToast({ message: '这次没重置成功，再点一次就好', kind: 'poke' });
          return;
        }
        // 立即切到新轮次与第一章：此后任何残留 flush 都带新 epoch。
        epochRef.current = resetResult.resetEpoch;
        clearScrollRestore();
        paragraphMetricsRef.current.clear();
        headerLayoutRef.current = { y: 0, height: 0 };
        chapterSlotRef.current = 0;
        paragraphIndexRef.current = 0;
        offsetRef.current = 0;
        restoreTargetRef.current = 0;
        restoredRef.current = true;
        didInitialSaveRef.current = true;
        reachedEndRef.current = false;
        localCharOffsetRef.current = 0;
        localAnchorContentHashRef.current = null;
        pagedPageInfoRef.current = null;
        // 从头重读：切回第一章时若正朗读第一章则解除防拉回，否则进入防拉回。
        syncTtsChapterDetachRef.current(chapters[0]?.chapterIndex ?? 0);
        chapterRef.current = {
          paragraphCount: chapters[0]?.paragraphCount ?? 0,
          isLast: chapters.length <= 1,
        };
        if (mountedRef.current) {
          if (isPagedTurnMode(turnModeRef.current)) {
            navigationTokenRef.current += 1;
            setPagedNavigation({
              token: navigationTokenRef.current,
              chapterSlot: 0,
              paragraphIndex: 0,
              localCharOffset: 0,
              anchorContentHash: null,
            });
          }
          setChapterSlot(0);
          setParagraphIndex(0);
          setPanel('none');
          onPanelChange?.(false);
          listRef.current?.scrollToOffset({ offset: 0, animated: false });
        }
        showPillToast({ message: '已重置阅读进度，从第一章重新开始', kind: 'checkin' });
      });
    }, [chapters, clearScrollRestore, onPanelChange, session.bookId]);

    /* ---------------- 正文列表 ---------------- */
    /**
     * 查阅模式依据段位：只在「当前章确为目标章」时才生效，防止切章后残留依据标识。
     * 比对一律用真实章号（`chapter.chapterIndex`），绝不用数组槽位。
     */
    const activeEvidenceParagraphIndex =
      isPreview &&
      evidenceChapterIndex !== null &&
      (chapter?.chapterIndex ?? null) === evidenceChapterIndex
        ? evidenceParagraphIndex
        : null;
    const paragraphMetas = useMemo(
      () =>
        classifyChapterParagraphs(chapter?.title ?? '', chapter?.paragraphs ?? [], {
          evidenceParagraphIndex: activeEvidenceParagraphIndex,
        }),
      [activeEvidenceParagraphIndex, chapter],
    );
    const paragraphItems = useMemo<readonly ParagraphItem[]>(() => {
      const paragraphs = chapter?.paragraphs ?? [];
      const items: ParagraphItem[] = [];
      for (let index = 0; index < paragraphs.length; index += 1) {
        if (paragraphMetas[index]?.hidden === true) {
          continue;
        }
        items.push({
          id: `${chapter?.id ?? 'chapter'}-${index}`,
          index,
          text: paragraphs[index] ?? '',
        });
      }
      return items;
    }, [chapter, paragraphMetas]);
    const paragraphItemsRef = useRef<readonly ParagraphItem[]>(paragraphItems);
    paragraphItemsRef.current = paragraphItems;

    /** Aa 面板「排版间距」三档切换：先更新本会话渲染态并落库，再按翻页模式重排落点。 */
    const changeSpacingPreset = useCallback(
      (next: ReaderSpacingPreset): void => {
        // 同值早退：重复点选当前档位不再落库，也不触发下一帧回锚抢滚。
        if (next === spacingPreset) {
          return;
        }
        setSpacingPreset(next);
        // 偏好持久化：写入失败不阻断当前会话（本会话内已实时切换）。
        const driver = getMobileDatabase();
        if (driver !== null) {
          void saveReaderPreferences(driver, { spacingPreset: next }).catch(() => {
            // 偏好写入失败不阻断当前会话。
          });
        }
        if (isPagedTurnMode(effectiveTurnMode)) {
          // 分页模式：冻结页首切片 + 递增导航 token 精准落页（自带分页守卫）。
          remapPagedForTypography();
          return;
        }
        // 滚动模式：等下一帧按段落索引把当前可见段锚回顶部。
        requestAnimationFrame(() => {
          if (!mountedRef.current) {
            return;
          }
          const slot = findScrollSlotForParagraphIndex(
            paragraphItemsRef.current,
            paragraphIndexRef.current,
          );
          // slot === 0 表示已在章首可见段：保留顶部章标题不被滚出屏幕。
          if (slot <= 0) {
            return;
          }
          try {
            listRef.current?.scrollToIndex({ index: slot, animated: false, viewPosition: 0 });
          } catch {
            // 未测量项由 onScrollToIndexFailed 兜底。
          }
        });
      },
      [effectiveTurnMode, remapPagedForTypography, spacingPreset],
    );

    /** Aa 面板「段首缩进」开关：先更新本会话渲染态并落库，再按翻页模式重排落点。 */
    const changeFirstLineIndent = useCallback(
      (next: boolean): void => {
        // 同值早退：重复点选当前档位不再落库，也不触发下一帧回锚抢滚。
        if (next === firstLineIndent) {
          return;
        }
        setFirstLineIndent(next);
        // 偏好持久化：写入失败不阻断当前会话（本会话内已实时切换）。
        const driver = getMobileDatabase();
        if (driver !== null) {
          void saveReaderPreferences(driver, { firstLineIndent: next }).catch(() => {
            // 偏好写入失败不阻断当前会话。
          });
        }
        if (isPagedTurnMode(effectiveTurnMode)) {
          // 分页模式：冻结页首切片 + 递增导航 token 精准落页（自带分页守卫）。
          remapPagedForTypography();
          return;
        }
        // 滚动模式：等下一帧按段落索引把当前可见段锚回顶部。
        requestAnimationFrame(() => {
          if (!mountedRef.current) {
            return;
          }
          const slot = findScrollSlotForParagraphIndex(
            paragraphItemsRef.current,
            paragraphIndexRef.current,
          );
          // slot === 0 表示已在章首可见段：保留顶部章标题不被滚出屏幕。
          if (slot <= 0) {
            return;
          }
          try {
            listRef.current?.scrollToIndex({ index: slot, animated: false, viewPosition: 0 });
          } catch {
            // 未测量项由 onScrollToIndexFailed 兜底。
          }
        });
      },
      [effectiveTurnMode, firstLineIndent, remapPagedForTypography],
    );

    const titleFontSize = Math.round(fontSize * 1.28);
    const titleLineHeight = Math.round(titleFontSize * 1.36);

    const handleViewableItemsChanged = useRef(
      (info: {
        readonly viewableItems: readonly {
          readonly index: number | null;
          readonly item?: ParagraphItem;
        }[];
      }): void => {
        const guardActive = Date.now() < restoreGuardUntilRef.current;
        // R03：长段进入视口即记录一个非零内容偏移（onLayout 在 cell 内拿不到内容区 y），
        // 后续若前面各段高度齐全，会由 resolveScrollParagraphAtOffset 用累计高度精确覆盖。
        // 隐藏段过滤后 FlatList 槽位 ≠ 真实段号，一律以 item.index 读写段落指标。
        for (const viewable of info.viewableItems) {
          const item = viewable.item;
          if (item === undefined) {
            continue;
          }
          const paragraphIndex = item.index;
          const existing = paragraphMetricsRef.current.get(paragraphIndex);
          if (existing === undefined) {
            paragraphMetricsRef.current.set(paragraphIndex, {
              y: Math.max(0, offsetRef.current),
              height: 0,
            });
          } else if (existing.y <= 0 && paragraphIndex > 0) {
            paragraphMetricsRef.current.set(paragraphIndex, {
              y: Math.max(0, offsetRef.current),
              height: existing.height,
            });
          }
        }
        const firstItem = info.viewableItems.find((viewable) => viewable.item !== undefined)?.item;
        if (firstItem !== undefined) {
          const nextIndex = firstItem.index;
          // 首帧恢复窗口内，比续读更靠前的可视项是恢复前的中间态，绝不写回。
          const rewind =
            guardActive &&
            (nextIndex < paragraphIndexRef.current ||
              (nextIndex === 0 &&
                paragraphIndexRef.current === initialParagraphIndex &&
                initialParagraphIndex > 0));
          if (!rewind && nextIndex !== paragraphIndexRef.current) {
            paragraphIndexRef.current = nextIndex;
            localCharOffsetRef.current = 0;
            localAnchorContentHashRef.current =
              chapters[chapterSlotRef.current]?.contentHash ?? null;
            setParagraphIndex(nextIndex);
            void queueProgressSave();
          }
        }
      },
    ).current;

    const viewabilityConfig = useRef({
      itemVisiblePercentThreshold: 1,
      minimumViewTime: 60,
    }).current;
    /**
     * 内容高度 / 视口高度测量完成后更新「是否已到全书末尾」。
     *
     * 不可滚动（`contentHeight <= viewportHeight`）时整章完全可见：
     * 末章即视为读完（短书 1 章 1 段底部可见即 100%），非末章不算完读。
     */
    const updateEndReached = useCallback(
      (contentHeight: number, viewportHeight: number, offsetY: number): void => {
        const isLast = chapterRef.current.isLast;
        if (!isLast || contentHeight <= 0 || viewportHeight <= 0) {
          if (reachedEndRef.current) {
            reachedEndRef.current = false;
            void queueProgressSave();
          }
          return;
        }
        const atEnd =
          contentHeight <= viewportHeight ||
          offsetY + viewportHeight >= contentHeight - 24;
        if (atEnd !== reachedEndRef.current) {
          reachedEndRef.current = atEnd;
          void queueProgressSave();
        }
      },
      [queueProgressSave],
    );

    const handleScroll = useCallback(
      (event: {
        readonly nativeEvent: {
          readonly contentOffset: { readonly y: number };
          readonly contentSize: { readonly height: number };
          readonly layoutMeasurement: { readonly height: number };
        };
      }) => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
        const y = Math.max(0, contentOffset.y);
        offsetRef.current = y;
        updateEndReached(contentSize.height, layoutMeasurement.height, y);
        if (!restoredRef.current) {
          // 首帧恢复期间的滚动事件可能来自恢复前的 0，绝不覆盖目标偏移。
          if (y === 0) {
            return;
          }
        }
        scheduleScrollFlush();
      },
      [scheduleScrollFlush, updateEndReached],
    );

    /** 首帧像素续读状态机（UX-12）：target > 0 时惰性创建，切章 / 重置 / 卸载时取消。 */
    const resolveRestoreController = useCallback((): ScrollRestoreController => {
      const existing = restoreControllerRef.current;
      if (existing !== null) {
        return existing;
      }
      const controller = createScrollRestoreController({
        target: restoreTargetRef.current,
        initialContentHeight: contentHeightRef.current,
        initialListHeight: listHeightRef.current,
        scrollToOffset: (offset) => {
          listRef.current?.scrollToOffset({ offset, animated: false });
        },
        markRestored: (offset) => {
          restoredRef.current = true;
          if (offset !== null) {
            offsetRef.current = offset;
          }
        },
      });
      restoreControllerRef.current = controller;
      return controller;
    }, []);

    const tryRestoreScroll = useCallback((contentHeight?: number) => {
      if (restoredRef.current) {
        return;
      }
      const target = restoreTargetRef.current;
      if (target > 0) {
        // UX-12：视口高度与内容高度都就绪才允许判定；onLayout 先到时绝不再绕过
        // 内容高度守卫直接抢滚，否则 scrollToOffset 会被 FlatList 静默吞掉。
        const controller = resolveRestoreController();
        if (contentHeight !== undefined) {
          contentHeightRef.current = contentHeight;
          controller.onContentSizeChange(contentHeight);
        } else {
          controller.onLayout(listHeightRef.current);
        }
        return;
      }
      // 没有像素偏移但续读落在章中段（例如上次切换章节后直接退出）：按段落索引回锚。
      const index = paragraphIndexRef.current;
      if (index > 0) {
        requestAnimationFrame(() => {
          try {
            const slot = findScrollSlotForParagraphIndex(
              paragraphItemsRef.current,
              paragraphIndexRef.current,
            );
            // slot === 0 表示已在章首可见段：保留顶部章标题不被滚出屏幕。
            if (slot <= 0) {
              return;
            }
            listRef.current?.scrollToIndex({ index: slot, animated: false, viewPosition: 0 });
          } catch {
            // 未测量项由 onScrollToIndexFailed 兜底。
          }
        });
      }
      restoredRef.current = true;
      offsetRef.current = 0;
    }, [resolveRestoreController]);

    /** 用户主动拖动：立即接管并标完成，清掉兜底定时器，不再把位置抢回续读目标。 */
    const handleScrollBeginDrag = useCallback((): void => {
      // 用户手动拖动：立即作废尚未执行的跳转 rAF 回调。
      ttsJumpOpSeqRef.current += 1;
      if (restoreControllerRef.current !== null) {
        restoreControllerRef.current.onUserDrag();
      }
      restoredRef.current = true;
      // 滚动模式防劫持（VAN-430）：听书朗读中用户手动翻看，暂停自动跟随 6 秒。
      if (
        ttsMiniBarVisibleRef.current &&
        ttsStateRef.current === 'playing' &&
        !ttsManualChapterDetachedRef.current
      ) {
        scrollFollowRef.current = pauseTtsScrollFollow(Date.now());
        ttsLastScrollParagraphRef.current = null;
        setTtsFollowVisible(true);
        if (scrollFollowTimerRef.current !== null) {
          clearTimeout(scrollFollowTimerRef.current);
        }
        scrollFollowTimerRef.current = setTimeout(() => {
          scrollFollowTimerRef.current = null;
          scrollFollowRef.current = resumeTtsScrollFollow();
          if (mountedRef.current) {
            setTtsFollowVisible(false);
          }
        }, TTS_SCROLL_FOLLOW_PAUSE_MS);
      }
    }, []);


    /**
     * 当前章可用朗读高亮：同章 + 非脱离守卫，绝不让旧章 / 脱离态残留高亮污染当页。
     */
    const activeChapterTtsHighlight =
      !isPreview &&
      !ttsManualDetached &&
      (ttsState === 'playing' || ttsState === 'paused') &&
      ttsHighlight !== null &&
      (ttsSessionChapterIndex === null || ttsSessionChapterIndex === chapter?.chapterIndex)
        ? ttsHighlight
        : null;

    const renderParagraph = useCallback(
      ({ item }: ListRenderItemInfo<ParagraphItem>): ReactElement => {
        // 只读查阅只呈现「原书依据」目标段，绝不把个人划线叠进依据视图。
        // 目标章比对一律用真实章号（`chapters[slot].chapterIndex`），绝不拿数组槽位比对。
        const meta = paragraphMetas[item.index];
        const showIndent = meta !== undefined && shouldIndentParagraph(meta, firstLineIndent);
        const isQuoteAttribution = meta?.role === 'quote_attribution';
        const supportsIdeographicSpace = doesReaderFontSupportIdeographicSpace(selectedBodyFont);
        const highlight = isPreview ? null : (anchoredByParagraph.get(item.index) ?? null);
        const peerNotes = isPreview ? [] : (peerBuckets.anchoredByParagraph.get(item.index) ?? []);
        const isEvidenceTarget =
          isPreview &&
          evidenceChapterIndex !== null &&
          (chapters[chapterSlot]?.chapterIndex ?? null) === evidenceChapterIndex &&
          evidenceParagraphIndex === item.index;
        const userNote =
          highlight === null
            ? ''
            : (highlight.notes.find((note) => note.source === 'user')?.body ?? '');
        const aiNote =
          highlight === null
            ? ''
            : (highlight.notes.find((note) => note.source === 'ai_companion')?.body ?? '');
        const well =
          paperTheme.key === 'night' ? 'rgba(234,228,215,0.08)' : lightColors.wash;
        const markerColor = paperTheme.key === 'night' ? paperTheme.ink2 : lightColors.done;
        const warningColor =
          paperTheme.key === 'night' ? darkColors.warning : lightColors.warning;
        // 滚动模式当前朗读句内联高亮（VAN-430）：仅活跃段落切三段，其余段落原样渲染。
        const ttsSplit =
          activeChapterTtsHighlight !== null &&
          activeChapterTtsHighlight.paragraphIndex === item.index
            ? splitParagraphForTtsHighlight(
                item.text,
                activeChapterTtsHighlight.utf16Start,
                activeChapterTtsHighlight.utf16End,
              )
            : null;
        const ttsHighlightColor = resolveTtsHighlightColor(paperTheme.key);

        const body = (
          <View
            style={styles.paragraphWrap}
            onLayout={(event) => {
              // R03 长段重映射：记录段落高度；FlatList cell 内 onLayout 的 y 相对 cell，
              // 不能直接当内容区坐标，只有正值才采信，真实 top 由章节头 + 累计高度计算。
              const previous = paragraphMetricsRef.current.get(item.index);
              const layoutY = event.nativeEvent.layout.y;
              paragraphMetricsRef.current.set(item.index, {
                y: layoutY > 0 ? layoutY : (previous?.y ?? 0),
                height: event.nativeEvent.layout.height,
              });
            }}
          >
            {highlight === null && !isEvidenceTarget ? null : (
              <View
                pointerEvents="none"
                style={[
                  styles.paragraphMarker,
                  { backgroundColor: isEvidenceTarget ? warningColor : markerColor },
                ]}
              />
            )}
            <View
              style={[
                styles.paragraphBody,
                highlight === null && !isEvidenceTarget
                  ? null
                  : { backgroundColor: well, borderRadius: radii.well },
              ]}
            >
              {isEvidenceTarget ? (
                <SansText style={[styles.evidenceLabel, { color: paperTheme.evidenceInk }]}>
                  原书依据
                </SansText>
              ) : null}
              <ReaderBodyText
                family={selectedBodyFont}
                maxFontSizeMultiplier={0}
                textBreakStrategy="simple"
                style={{
                  fontSize,
                  lineHeight,
                  color: isQuoteAttribution ? paperTheme.ink2 : paperTheme.ink,
                  textAlign: isQuoteAttribution ? 'right' : 'left',
                }}
              >
                {ttsSplit !== null ? (
                  <>
                    {showIndent && supportsIdeographicSpace === false ? (
                      <Text style={{ fontFamily: 'sans-serif', opacity: 0 }}>
                        {READER_FIRST_LINE_INDENT}
                      </Text>
                    ) : showIndent ? (
                      READER_FIRST_LINE_INDENT
                    ) : null}
                    {ttsSplit.before}
                    <Text style={{ backgroundColor: ttsHighlightColor }}>{ttsSplit.active}</Text>
                    {ttsSplit.after}
                  </>
                ) : showIndent && supportsIdeographicSpace === false ? (
                  <>
                    <Text style={{ fontFamily: 'sans-serif', opacity: 0 }}>
                      {READER_FIRST_LINE_INDENT}
                    </Text>
                    {item.text}
                  </>
                ) : showIndent ? (
                  formatParagraphDisplayText(item.text, true)
                ) : (
                  item.text
                )}
              </ReaderBodyText>
              {isEvidenceTarget && evidenceQuote !== undefined && evidenceQuote.trim().length > 0 ? (
                <SansText
                  style={[styles.evidenceQuote, { color: paperTheme.ink2 }]}
                  numberOfLines={3}
                >
                  {`题目引文：${evidenceQuote.trim()}`}
                </SansText>
              ) : null}
            </View>
            {highlight === null ? null : (
              <Pressable
                onPress={() => {
                  handleOpenParagraph(item.index, item.text);
                }}
                accessibilityRole="button"
                accessibilityLabel={`编辑第 ${item.index + 1} 段的想法`}
                style={({ pressed }) => [
                  styles.noteBubble,
                  { borderColor: paperTheme.hairline },
                  pressed ? styles.pressed : null,
                ]}
              >
                <SansText style={[styles.noteEyebrow, { color: paperTheme.ink2 }]}>
                  {highlight.isFavorite ? '我的想法 · 已收藏' : '我的想法'}
                  {highlight.sharedToClub ? ` · ${SHARE_COPY.tagOn}` : ''}
                </SansText>
                <SansText
                  style={[styles.noteText, { color: paperTheme.ink }]}
                  numberOfLines={3}
                >
                  {userNote.length > 0 ? userNote : aiNote.length > 0 ? aiNote : '还没有写下想法'}
                </SansText>
              </Pressable>
            )}
            {peerNotes.map((peer) => (
              <View
                key={`peer-note-${peer.highlightId}`}
                accessibilityLabel={`书友${peer.displayName}在第 ${item.index + 1} 段的批注`}
                style={[styles.peerNoteBubble, { borderColor: paperTheme.hairline }]}
              >
                <SansText style={[styles.noteEyebrow, { color: paperTheme.ink2 }]}>
                  {`${peer.displayName} 的亲友批注`}
                </SansText>
                <SansText
                  style={[styles.noteText, { color: paperTheme.ink2 }]}
                  numberOfLines={3}
                >
                  {describePeerHighlightNote(peer)}
                </SansText>
              </View>
            ))}
          </View>
        );

        if (isPreview) {
          return (
            <View style={[styles.paragraphGap, { marginBottom: paragraphGap }]}>{body}</View>
          );
        }
        return (
          <Pressable
            onPress={() => {
              handleOpenParagraph(item.index, item.text);
            }}
            onLongPress={() => {
              handleOpenParagraph(item.index, item.text);
            }}
            accessibilityRole="button"
            accessibilityLabel={`第 ${item.index + 1} 段，打开段落操作`}
            style={({ pressed }) => [
              styles.paragraphGap,
              { marginBottom: paragraphGap },
              pressed ? styles.paragraphPressed : null,
            ]}
          >
            {body}
          </Pressable>
        );
      },
      [
        anchoredByParagraph,
        activeChapterTtsHighlight,
        chapterSlot,
        chapters,
        evidenceChapterIndex,
        evidenceParagraphIndex,
        evidenceQuote,
        firstLineIndent,
        fontSize,
        handleOpenParagraph,
        isPreview,
        lineHeight,
        paperTheme.hairline,
        paperTheme.ink,
        paperTheme.ink2,
        paperTheme.key,
        paragraphGap,
        paragraphMetas,
        selectedBodyFont,
      ],
    );

    const header = useMemo(
      () => (
        <View
          style={styles.chapterHead}
          onLayout={(event) => {
            headerLayoutRef.current = {
              y: event.nativeEvent.layout.y,
              height: event.nativeEvent.layout.height,
            };
          }}
        >
          <View style={styles.chapterEyebrowRow}>
            <SansText
              style={{
                fontSize: 11,
                lineHeight: 15,
                fontWeight: '600',
                letterSpacing: 1.2,
                color: paperTheme.ink2,
              }}
            >
              {`第 ${chapterSlot + 1} / ${chapters.length} 章`}
            </SansText>
            {!isPreview && chapterNoteCount > 0 ? (
              <Pressable
                onPress={() => {
                  openChapterNotes('all');
                }}
                accessibilityRole="button"
                accessibilityLabel={`查看本章 ${chapterNoteCount} 条批注`}
                hitSlop={10}
                style={({ pressed }) => [
                  styles.chapterNotesKey,
                  pressed ? styles.pressed : null,
                ]}
              >
                <SansText style={{ fontSize: 12, lineHeight: 16, color: paperTheme.ink2 }}>
                  {`本章批注 ${chapterNoteCount}`}
                </SansText>
              </Pressable>
            ) : null}
          </View>
          <SerifText
            maxFontSizeMultiplier={0}
            style={{
              fontSize: titleFontSize,
              lineHeight: titleLineHeight,
              color: paperTheme.ink,
              marginTop: 10,
            }}
          >
            {chapter?.title ?? session.title}
          </SerifText>
          {chapterNotes !== null &&
          !isPreview &&
          chapterNotes.summary.length > 0 &&
          !summaryHintDismissed ? (
            <Pressable
              onPress={() => {
                openChapterNotes('summary');
              }}
              accessibilityRole="button"
              accessibilityLabel={`本章有 ${chapterNotes.summary.length} 条更新前的历史批注，查看汇总`}
              style={({ pressed }) => [
                styles.summaryHint,
                {
                  borderColor: paperTheme.hairline,
                  backgroundColor:
                    paperTheme.key === 'night' ? 'rgba(234,228,215,0.08)' : lightColors.wash,
                },
                pressed ? styles.pressed : null,
              ]}
            >
              <View style={styles.summaryHintBody}>
                <SansText style={{ fontSize: 12.5, lineHeight: 18, color: paperTheme.ink }}>
                  {`本章有 ${chapterNotes.summary.length} 条更新前的历史批注 · 查看汇总`}
                </SansText>
                <SansText style={{ fontSize: 11.5, lineHeight: 16, color: paperTheme.ink2 }}>
                  原引文与想法都在，段落已改动所以不挂正文
                </SansText>
              </View>
              <Pressable
                onPress={() => {
                  setSummaryHintDismissed(true);
                }}
                accessibilityRole="button"
                accessibilityLabel="收起历史批注提示"
                hitSlop={10}
                style={({ pressed }) => [
                  styles.summaryHintDismiss,
                  pressed ? styles.pressed : null,
                ]}
              >
                <SansText style={{ fontSize: 12, lineHeight: 16, color: paperTheme.ink2 }}>
                  收起
                </SansText>
              </Pressable>
            </Pressable>
          ) : null}
          <View style={[styles.chapterHairline, { backgroundColor: paperTheme.hairline }]} />
        </View>
      ),
      [
        chapter?.title,
        chapterSlot,
        chapterNoteCount,
        chapterNotes,
        chapters.length,
        isPreview,
        openChapterNotes,
        paperTheme.hairline,
        paperTheme.ink,
        paperTheme.ink2,
        paperTheme.key,
        session.title,
        summaryHintDismissed,
        titleFontSize,
        titleLineHeight,
      ],
    );

    const footer = useMemo(
      () => (
        <View style={styles.chapterFoot}>
          <View style={[styles.footHairline, { backgroundColor: paperTheme.hairline }]} />
          {isPreview ? (
            // 查阅层不提供章节跳转：只让人看这一条依据，退出即回到原阅读位置。
            <View style={styles.footPreviewRow}>
              <SansText style={{ fontSize: 12.5, lineHeight: 18, color: paperTheme.ink2 }}>
                此处只读 · 退出后回到上次阅读位置
              </SansText>
            </View>
          ) : (
            <View style={styles.footActions}>
              <Pressable
                onPress={() => {
                  goToChapter(chapterSlot - 1);
                }}
                disabled={chapterSlot <= 0}
                accessibilityRole="button"
                accessibilityLabel="上一章"
                accessibilityState={{ disabled: chapterSlot <= 0 }}
                style={({ pressed }) => [
                  styles.footKey,
                  { borderColor: paperTheme.hairline },
                  chapterSlot <= 0 ? styles.disabled : null,
                  pressed && chapterSlot > 0 ? styles.pressed : null,
                ]}
              >
                <ChevronLeft size={15} strokeWidth={1.9} color={paperTheme.ink2} />
                <SansText style={{ fontSize: 13, lineHeight: 17, color: paperTheme.ink2 }}>
                  上一章
                </SansText>
              </Pressable>
              {isLastChapter ? (
                <SansText style={{ fontSize: 12.5, lineHeight: 17, color: paperTheme.ink2 }}>
                  已读至全书末尾
                </SansText>
              ) : (
                <Pressable
                  onPress={() => {
                    goToChapter(chapterSlot + 1);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="下一章"
                  style={({ pressed }) => [
                    styles.footKey,
                    { borderColor: paperTheme.hairline },
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <SansText style={{ fontSize: 13, lineHeight: 17, color: paperTheme.ink2 }}>
                    下一章
                  </SansText>
                  <ChevronRight size={15} strokeWidth={1.9} color={paperTheme.ink2} />
                </Pressable>
              )}
            </View>
          )}
        </View>
      ),
      [
        chapterSlot,
        goToChapter,
        isLastChapter,
        isPreview,
        paperTheme.hairline,
        paperTheme.ink2,
      ],
    );

    /* ---------------- 听书展示派生值（VAN-431） ---------------- */
    const ttsVoiceName = resolveVoiceSpec(ttsVoiceId).name;
    // 底部播控条占用空间与是否渲染分离：打开任意面板只隐藏播控条，视口预留高度不变（零重分页）。
    const reserveTtsBarSpace = !isPreview && ttsMiniBarVisible;
    const renderTtsBar = reserveTtsBarSpace && panel === 'none';
    const ttsPlayingChapterLabel =
      (ttsSessionChapterIndex !== null
        ? chapters.find((item) => item.chapterIndex === ttsSessionChapterIndex)?.title
        : undefined) ??
      chapter?.title ??
      '';
    const ttsAudioKeyActive = panel === 'tts' || (ttsMiniBarVisible && isActiveTtsState(ttsState));
    const ttsSleepMinutesRemaining =
      ttsSleepTimer === 'off' || ttsSleepTimer === 'end_of_chapter' || ttsSleepRemainingMs === null
        ? null
        : Math.max(1, Math.ceil(ttsSleepRemainingMs / 60000));
    const ttsPanelSleepRemainingLabel =
      ttsSleepMinutesRemaining === null ? null : `剩余 ${ttsSleepMinutesRemaining} 分`;
    const ttsMiniBarSleepLabel =
      ttsSleepTimer === 'end_of_chapter'
        ? '播完本章停止'
        : ttsSleepMinutesRemaining === null
          ? null
          : `定时关闭 ${ttsSleepMinutesRemaining} 分`;
    const ttsAudioKeyLabel = ttsAudioKeyActive ? '打开听书控制' : '开始离线听书';

    /* ---------------- 渲染 ---------------- */
    return (
      // collapsable={false}：封死原生 ViewGroup 堆叠上下文，内部 topBar(zIndex:2) 与
      // companionLayer(zIndex:3) 绝不越级穿透到外层覆盖层（安卓 Fabric 视图拍平防线）。
      <View
        collapsable={false}
        style={[StyleSheet.absoluteFill, styles.root, { backgroundColor: paperTheme.paper }]}
      >
        {/* 顶栏：不透明纸色实底 + 状态栏安全区，正文上滚不撞系统图标。
            分页模式（slide / curl，非查阅）：绝对定位浮层，初始隐藏，只驱动 opacity /
            translateY / pointerEvents，绝不改变正文容器尺寸；scroll 与查阅
            模式保持正常文档流常显。两种模式共用同一棵顶栏结构。 */}
        <Animated.View
          pointerEvents={pagedTopBarPointerEvents}
          style={[
            styles.topBar,
            isPagedTurnMode(effectiveTurnMode)
              ? [styles.topBarFloating, { backgroundColor: paperTheme.paper, paddingTop: insets.top }]
              : [{ backgroundColor: paperTheme.paper, paddingTop: insets.top }],
            isPagedTurnMode(effectiveTurnMode) ? topBarAnimatedStyle : null,
          ]}
        >
          <View style={styles.topBarRow}>
            <ReaderIconKey
              icon={ArrowLeft}
              label={isPreview ? '退出原书依据查阅' : '退出阅读并保存进度'}
              onPress={requestExit}
              theme={paperTheme}
            />
            <Pressable
              style={styles.topTitle}
              onPress={() => {
                if (isPreview) {
                  return;
                }
                togglePanel('toc');
              }}
              accessibilityRole="button"
              accessibilityLabel={`《${session.title}》${chapter?.title ?? ''}，打开章节目录`}
            >
              <SansText
                numberOfLines={1}
                style={{ fontSize: 14, lineHeight: 19, fontWeight: '600', color: paperTheme.ink }}
              >
                {chapter?.title ?? session.title}
              </SansText>
            </Pressable>
            {/* 只读查阅只保留返回条：不提供目录 / 字号入口，物理返回键必然直接退出查阅层。 */}
            {isPreview ? null : (
              <>
                <ReaderTextKey
                  label="目录"
                  accessibilityLabel="打开章节目录"
                  active={panel === 'toc'}
                  onPress={() => {
                    togglePanel('toc');
                  }}
                  theme={paperTheme}
                />
                <ReaderTextKey
                  label="Aa"
                  accessibilityLabel="调整字号、字体与纸色"
                  active={panel === 'appearance'}
                  onPress={() => {
                    togglePanel('appearance');
                  }}
                  theme={paperTheme}
                />
                <ReaderAudioKey
                  theme={paperTheme}
                  active={ttsAudioKeyActive}
                  accessibilityLabel={ttsAudioKeyLabel}
                  onPress={handleAudioKeyPress}
                />
              </>
            )}
          </View>
          <View style={[styles.topBarHairline, { backgroundColor: paperTheme.hairline }]} />
        </Animated.View>

        {isPreview ? (
          <Pressable
            onPress={requestExit}
            accessibilityRole="button"
            accessibilityLabel="正在查看原书依据，返回上次阅读位置"
            style={({ pressed }) => [
              styles.evidenceBar,
              {
                backgroundColor:
                  paperTheme.key === 'night' ? 'rgba(234,228,215,0.10)' : lightColors.wash,
                borderBottomColor: paperTheme.hairline,
              },
              pressed ? styles.pressed : null,
            ]}
          >
            <View style={styles.evidenceBarBody}>
              <SansText style={[styles.evidenceBarTitle, { color: paperTheme.ink }]}>
                正在查看原书依据 · 返回上次阅读位置
              </SansText>
              <SansText
                numberOfLines={1}
                style={[styles.evidenceBarMeta, { color: paperTheme.ink2 }]}
              >
                {evidenceReturnLabel !== undefined && evidenceReturnLabel.length > 0
                  ? `${evidenceReturnLabel} · 退出不改动阅读进度`
                  : '退出不会改动阅读进度与最远读到'}
              </SansText>
            </View>
            <ChevronRight size={17} strokeWidth={1.9} color={paperTheme.ink2} />
          </Pressable>
        ) : null}

        {/* 正文：分页模式（slide / curl，非查阅）渲染固定视口 PagedReaderView；scroll /
            查阅模式保持单份 FlatList，绝不复制两棵大列表。 */}
        {isPagedTurnMode(effectiveTurnMode) && !isPreview ? (
          <PagedReaderView
            bookId={session.bookId}
            chapters={chapters}
            chapterSlot={chapterSlot}
            onChapterSlotChange={handlePagedChapterSlotChange}
            navigation={pagedNavigation}
            fontSize={fontSize}
            fontFamily={selectedBodyFont}
            paperTheme={paperTheme}
            lineHeight={lineHeight}
            paragraphGap={paragraphGap}
            firstLineIndent={firstLineIndent}
            evidenceParagraphIndex={activeEvidenceParagraphIndex}
            supportsIdeographicSpace={doesReaderFontSupportIdeographicSpace(selectedBodyFont)}
            turnMode={effectiveTurnMode === 'curl' ? 'curl' : 'slide'}
            gesturesEnabled={panel === 'none'}
            annotatedParagraphs={annotatedParagraphSet}
            onOpenParagraph={handlePagedOpenParagraph}
            onPageChanged={handlePagedPageChanged}
            onToggleChrome={handlePagedToggleChrome}
            onBoundaryFeedback={handlePagedBoundaryFeedback}
            onUserTurn={dismissPagedGuide}
            onPagedReadyChange={setPagedViewportReady}
            ttsHighlight={activeChapterTtsHighlight}
            bottomReserveHeight={reserveTtsBarSpace ? TTS_MINI_BAR_HEIGHT + 1 : 0}
          />
        ) : (
        <FlatList
          key={chapter?.id ?? 'empty'}
          ref={listRef}
          data={paragraphItems}
          renderItem={renderParagraph}
          keyExtractor={(item) => item.id}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
          contentContainerStyle={[
            styles.bodyContent,
            reserveTtsBarSpace
              ? { paddingBottom: 32 + TTS_MINI_BAR_HEIGHT + insets.bottom }
              : null,
          ]}
          style={styles.body}
          showsVerticalScrollIndicator={false}
          onScroll={handleScroll}
          scrollEventThrottle={16}
          onLayout={(event) => {
            listHeightRef.current = event.nativeEvent.layout.height;
            tryRestoreScroll();
          }}
          onContentSizeChange={(_width, height) => {
            contentHeightRef.current = height;
            tryRestoreScroll(height);
            // 内容高度足够后判断「不可滚动 / 已到底」，覆盖短书与首帧整章可见的情况。
            updateEndReached(height, listHeightRef.current, offsetRef.current);
          }}
          onScrollBeginDrag={handleScrollBeginDrag}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={9}
          removeClippedSubviews
          onViewableItemsChanged={handleViewableItemsChanged}
          viewabilityConfig={viewabilityConfig}
          onScrollToIndexFailed={(info) => {
            listRef.current?.scrollToOffset({
              offset: Math.max(0, info.averageItemLength * info.index),
              animated: false,
            });
          }}
          ListEmptyComponent={
            <SansText style={{ fontSize: 14, lineHeight: 21, color: paperTheme.ink2 }}>
              这一章还没有正文，切到相邻章节继续读。
            </SansText>
          }
        />
        )}

        {/* 翻页首次操作指引：绝对定位、不拦截触摸的兄弟浮层；老用户首帧绝不闪现。 */}
        {pagedGuideState === 'visible' &&
        pagedViewportReady &&
        isPagedTurnMode(effectiveTurnMode) &&
        !isPreview ? (
          <View
            pointerEvents="none"
            style={[styles.pagedGuideWrap, { bottom: insets.bottom + 76 }]}
          >
            <View style={[styles.pagedGuideBubble, { backgroundColor: paperTheme.ink }]}>
              <SansText
                style={[styles.pagedGuideText, { color: paperTheme.paper }]}
                maxFontSizeMultiplier={1}
              >
                左滑或点右侧翻页 · 轻点中间呼出菜单
              </SansText>
            </View>
          </View>
        ) : null}

        {/* 纸色切换覆盖层：仅一层旧纸色纯色，pointerEvents none，绝不复制正文。 */}
        {departingPaper === null ? null : (
          <Animated.View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: departingPaper.paper },
              departingStyle,
            ]}
          />
        )}

        {/* 离线听书（VAN-431）：底部极简播控条 + 滚动模式防劫持浮标；查阅模式绝不渲染。 */}
        {renderTtsBar ? (
          <>
            {ttsFollowVisible && !isPagedTurnMode(effectiveTurnMode) ? (
              <ReaderTtsFollowPill
                theme={paperTheme}
                bottomOffset={insets.bottom + TTS_MINI_BAR_HEIGHT + 14}
                onPress={handleResumeScrollFollow}
              />
            ) : null}
            <ReaderTtsMiniBar
              theme={paperTheme}
              insetsBottom={insets.bottom}
              state={ttsState}
              voiceName={ttsVoiceName}
              speed={ttsSpeed}
              sleepLabel={ttsMiniBarSleepLabel}
              onOpenPanel={() => {
                updatePanel('tts');
              }}
              onTogglePlay={handleToggleTtsPlayPause}
              onNext={handleTtsNext}
              onExit={handleExitTts}
            />
          </>
        ) : null}

        {/* 面板：遮罩 + 底部实底纸色卡。AI 伴读抽屉自带 BottomSheet 遮罩，单独渲染。 */}
        {panel === 'none' || panel === 'ai_companion' ? null : (
          <View style={StyleSheet.absoluteFill}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="收起面板"
              style={[styles.scrim, { backgroundColor: appColors.scrim }]}
              onPress={() => {
                updatePanel('none');
              }}
            />
            {panel === 'toc' ? (
              <PanelShell title={`章节目录 · ${chapters.length} 章`} theme={paperTheme} bottomInset={insets.bottom}>
                <FlatList
                  data={chapters}
                  keyExtractor={(item) => item.id}
                  style={styles.tocList}
                  contentContainerStyle={styles.tocContent}
                  showsVerticalScrollIndicator={false}
                  renderItem={({ item, index }) => {
                    const active = index === chapterSlot;
                    return (
                      <Pressable
                        onPress={() => {
                          handleTocSelect(index);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={`第 ${index + 1} 章 ${item.title}`}
                        accessibilityState={{ selected: active }}
                        style={({ pressed }) => [
                          styles.tocRow,
                          active ? { backgroundColor: paperTheme.hairline } : null,
                          pressed ? styles.pressed : null,
                        ]}
                      >
                        <SansText
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            fontSize: 14,
                            lineHeight: 19,
                            fontWeight: active ? '600' : '400',
                            color: active ? paperTheme.ink : paperTheme.ink2,
                          }}
                        >
                          {`${index + 1}. ${item.title}`}
                        </SansText>
                        {active ? (
                          <SansText style={{ fontSize: 10.5, lineHeight: 14, color: paperTheme.ink2 }}>
                            在读
                          </SansText>
                        ) : null}
                      </Pressable>
                    );
                  }}
                />
              </PanelShell>
            ) : panel === 'tts' && !isPreview ? (
              <ReaderTtsPanel
                theme={paperTheme}
                insetsBottom={insets.bottom}
                bookTitle={session.title}
                chapterLabel={ttsPlayingChapterLabel}
                state={ttsState}
                voiceId={ttsVoiceId}
                speed={ttsSpeed}
                sleepTimer={ttsSleepTimer}
                sleepRemainingLabel={ttsPanelSleepRemainingLabel}
                voiceStatuses={ttsVoiceStatuses}
                downloads={ttsDownloads}
                onPrev={handleTtsPrev}
                onTogglePlay={handleToggleTtsPlayPause}
                onNext={handleTtsNext}
                onSelectSpeed={handleSelectSpeed}
                onSelectSleepTimer={handleSelectSleepTimer}
                onSelectVoice={handleVoiceRowPress}
                onDownloadVoice={handleDownloadVoice}
                onCancelDownload={handleCancelVoiceDownload}
                onDeleteVoice={handleDeleteVoice}
                onExitTts={handleExitTts}
                detached={ttsManualDetached}
                onJumpToPlayingChapter={handleJumpToTtsPlayingChapter}
                onStartHere={handleStartTtsFromCurrentChapter}
              />
            ) : panel === 'appearance' ? (
              <PanelShell title="外观与纸色" theme={paperTheme} bottomInset={insets.bottom} scrollable>
                <View style={styles.paperSection}>
                  <View style={styles.paperHeading}>
                    <SansText style={{ fontSize: 12.5, lineHeight: 17, color: paperTheme.ink2 }}>
                      {followAppPaperTheme
                        ? `护眼纸色 · 跟随${isAppDark ? '深色' : '浅色'}`
                        : '护眼纸色'}
                    </SansText>
                    <Pressable
                      onPress={restoreFollowAppPaper}
                      accessibilityRole="button"
                      accessibilityLabel={
                        followAppPaperTheme ? '跟随外观，当前已开启' : '恢复跟随全局外观'
                      }
                      accessibilityState={{ selected: followAppPaperTheme }}
                      hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                      style={({ pressed }) => [
                        styles.followAppPill,
                        {
                          borderColor: followAppPaperTheme ? paperTheme.ink : paperTheme.hairline,
                          backgroundColor: followAppPaperTheme ? paperTheme.ink : 'transparent',
                        },
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      <SansText
                        style={{
                          fontSize: 12,
                          lineHeight: 16,
                          fontWeight: followAppPaperTheme ? '600' : '400',
                          color: followAppPaperTheme ? paperTheme.paper : paperTheme.ink2,
                        }}
                      >
                        跟随外观
                      </SansText>
                    </Pressable>
                  </View>
                  <View style={styles.paperRow}>
                    {PAPER_OPTIONS.map((option) => {
                      const selected = option.key === paperKey;
                      return (
                        <Pressable
                          key={option.key}
                          onPress={() => {
                            switchPaper(option.key);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`切换到${option.label}纸色`}
                          accessibilityState={{ selected }}
                          style={({ pressed }) => [styles.paperKey, pressed ? styles.pressed : null]}
                        >
                          <View
                            style={[
                              styles.paperSwatch,
                              {
                                backgroundColor: readerPaperThemes[option.key].paper,
                                borderColor: selected ? paperTheme.ink : paperTheme.hairline,
                              },
                            ]}
                          />
                          <SansText
                            style={{
                              fontSize: 12.5,
                              lineHeight: 17,
                              fontWeight: selected ? '600' : '400',
                              color: selected ? paperTheme.ink : paperTheme.ink2,
                            }}
                          >
                            {option.label}
                          </SansText>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
                <View style={[styles.panelHairlineInner, { backgroundColor: paperTheme.hairline }]} />
                <View style={styles.fontRow}>
                  <SansText style={{ fontSize: 12.5, lineHeight: 17, color: paperTheme.ink2 }}>
                    正文字号
                  </SansText>
                  <View style={styles.fontControls}>
                    <Pressable
                      onPress={() => {
                        changeFontSize(stepReaderFontSize(fontSize, -1));
                      }}
                      disabled={fontSize <= FONT_MIN}
                      accessibilityRole="button"
                      accessibilityLabel="调小字号"
                      accessibilityState={{ disabled: fontSize <= FONT_MIN }}
                      style={({ pressed }) => [
                        styles.fontKey,
                        { borderColor: paperTheme.hairline },
                        fontSize <= FONT_MIN ? styles.disabled : null,
                        pressed && fontSize > FONT_MIN ? styles.pressed : null,
                      ]}
                    >
                      <SansText style={{ fontSize: 14, lineHeight: 18, color: paperTheme.ink }}>A-</SansText>
                    </Pressable>
                    <SansText
                      style={{
                        minWidth: 62,
                        textAlign: 'center',
                        fontSize: 14,
                        lineHeight: 18,
                        fontWeight: '600',
                        color: paperTheme.ink,
                      }}
                    >
                      {`${fontSize} 号`}
                    </SansText>
                    <Pressable
                      onPress={() => {
                        changeFontSize(stepReaderFontSize(fontSize, 1));
                      }}
                      disabled={fontSize >= FONT_MAX}
                      accessibilityRole="button"
                      accessibilityLabel="调大字号"
                      accessibilityState={{ disabled: fontSize >= FONT_MAX }}
                      style={({ pressed }) => [
                        styles.fontKey,
                        { borderColor: paperTheme.hairline },
                        fontSize >= FONT_MAX ? styles.disabled : null,
                        pressed && fontSize < FONT_MAX ? styles.pressed : null,
                      ]}
                    >
                      <SansText style={{ fontSize: 14, lineHeight: 18, color: paperTheme.ink }}>A+</SansText>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        changeFontSize(FONT_DEFAULT);
                      }}
                      disabled={fontSize === FONT_DEFAULT}
                      accessibilityRole="button"
                      accessibilityLabel="恢复默认字号"
                      accessibilityState={{ disabled: fontSize === FONT_DEFAULT }}
                      style={({ pressed }) => [
                        styles.defaultKey,
                        { backgroundColor: paperTheme.hairline },
                        fontSize === FONT_DEFAULT ? styles.disabled : null,
                        pressed && fontSize !== FONT_DEFAULT ? styles.pressed : null,
                      ]}
                    >
                      <SansText style={{ fontSize: 12, lineHeight: 16, color: paperTheme.ink }}>
                        默认
                      </SansText>
                    </Pressable>
                  </View>
                </View>
                <View style={[styles.panelHairlineInner, { backgroundColor: paperTheme.hairline }]} />
                <ReaderFontControls
                  state={bodyFonts}
                  theme={paperTheme}
                  controller={bodyFontController.current}
                  loadedBuiltinFonts={loadedBuiltinFonts}
                />
                {/* 排版间距 / 段首缩进（VAN-436 阶段 2）与翻页方式三档（VAN-320 阶段 3B）：
                    hairline 分隔，查阅模式不展示。 */}
                {isPreview ? null : (
                  <>
                    <View style={[styles.panelHairlineInner, { backgroundColor: paperTheme.hairline }]} />
                    <ReaderTypographyControls
                      spacingPreset={spacingPreset}
                      firstLineIndent={firstLineIndent}
                      theme={paperTheme}
                      onChangeSpacingPreset={changeSpacingPreset}
                      onChangeFirstLineIndent={changeFirstLineIndent}
                    />
                    <View style={[styles.panelHairlineInner, { backgroundColor: paperTheme.hairline }]} />
                    <ReaderTurnModeControls
                      turnMode={turnMode}
                      theme={paperTheme}
                      onChange={changeTurnMode}
                    />
                  </>
                )}
                {/* 只读查阅时隐藏「从头重读」：绝不让人在查阅层误重置阅读进度。 */}
                {isPreview ? null : (
                  <>
                    <View style={[styles.panelHairlineInner, { backgroundColor: paperTheme.hairline }]} />
                    <Pressable
                      onPress={() => {
                        if (!confirmReset) {
                          setConfirmReset(true);
                          return;
                        }
                        handleResetProgress();
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={confirmReset ? '确认从头重读' : '从头重读'}
                      style={({ pressed }) => [styles.resetRow, pressed ? styles.pressed : null]}
                    >
                      <SansText
                        style={{
                          fontSize: 13.5,
                          lineHeight: 18,
                          fontWeight: confirmReset ? '600' : '400',
                          color: confirmReset
                            ? (paperTheme.key === 'night' ? darkColors.warning : lightColors.warning)
                            : paperTheme.ink2,
                        }}
                      >
                        {confirmReset ? '确认从头重读' : '从头重读'}
                      </SansText>
                      <SansText style={{ fontSize: 11.5, lineHeight: 15, color: paperTheme.ink2 }}>
                        {confirmReset ? '再点一次即清零进度' : '回到第一章开头'}
                      </SansText>
                    </Pressable>
                  </>
                )}
              </PanelShell>
            ) : panel === 'paragraph' && paragraphTarget !== null ? (
              <ParagraphActionsPanel
                key={`${chapterSlot}:${paragraphTarget.paragraphIndex}`}
                theme={paperTheme}
                insetsBottom={insets.bottom}
                target={paragraphTarget}
                busy={highlightBusy || chapterNotesStatus === 'loading'}
                shareAvailability={shareAvailability}
                noteDraft={noteDraft}
                onChangeNote={handleNoteChange}
                onToggleFavorite={handleToggleFavorite}
                onToggleShared={handleToggleShared}
                onSaveNote={handleSaveNote}
                onDelete={() => {
                  const active = paragraphTarget.highlight;
                  if (active !== null) {
                    handleDeleteHighlight(active.id);
                  }
                }}
                onAskAiCompanion={() => {
                  openCompanion({
                    chapterIndex: paragraphTarget.chapterIndex,
                    paragraphIndex: paragraphTarget.paragraphIndex,
                    quote: paragraphTarget.quote,
                  });
                }}
              />
            ) : (
              <ChapterNotesPanel
                theme={paperTheme}
                insetsBottom={insets.bottom}
                title={notesScope === 'summary' ? '本章批注汇总' : '本章全部批注'}
                records={notesPanelRecords}
                readOnly={isPreview}
                onDelete={handleDeleteHighlight}
                peerRecords={notesPanelPeerRecords}
              />
            )}
          </View>
        )}

        {/* AI 伴读抽屉：自带 BottomSheet 遮罩与吸附点，独立于上方通用面板层。
            外层 absoluteFill + zIndex 保证遮罩盖住顶栏（顶栏自身 zIndex: 2）。 */}
        {panel === 'ai_companion' && companionTarget !== null ? (
          <View style={[StyleSheet.absoluteFill, styles.companionLayer]}>
            <AiCompanionSheet
              theme={paperTheme}
              insetsBottom={insets.bottom}
              chapterIndex={companionTarget.chapterIndex}
              paragraphIndex={companionTarget.paragraphIndex}
              quote={companionTarget.quote}
              hasApiKey={companionHasApiKey}
              onAsk={askCompanion}
              asking={companionAsking}
              outcome={companionOutcome}
              lastQuestion={companionQuestion}
              onClose={closeCompanion}
              onNavigateToSettings={handleNavigateToSettings}
              onSaveAsNote={saveCompanionAsNote}
              savedAsNote={companionSaved}
            />
          </View>
        ) : null}
      </View>
    );
  },
);

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  companionLayer: {
    zIndex: 3,
  },
  topBar: {
    zIndex: 2,
  },
  topBarFloating: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
  },
  pagedGuideWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 24,
  },
  pagedGuideBubble: {
    borderRadius: radii.full,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  pagedGuideText: {
    fontSize: 13,
    lineHeight: 18,
  },
  topBarRow: {
    height: BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 2,
    paddingHorizontal: 6,
  },
  topBarHairline: {
    height: StyleSheet.hairlineWidth,
  },
  iconKeyHit: {
    width: TOUCH,
    height: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconKeyCircle: {
    width: 36,
    height: 36,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topTitle: {
    flex: 1,
    minHeight: TOUCH,
    justifyContent: 'center',
    paddingHorizontal: 6,
    rowGap: 1,
  },
  textKey: {
    minWidth: TOUCH,
    height: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flex: 1,
  },
  bodyContent: {
    paddingHorizontal: BODY_PADDING_H,
    paddingTop: 20,
    paddingBottom: 32,
  },
  chapterHead: {
    paddingBottom: 18,
  },
  chapterHairline: {
    height: StyleSheet.hairlineWidth,
    marginTop: 18,
  },
  chapterFoot: {
    paddingTop: 12,
  },
  footHairline: {
    height: StyleSheet.hairlineWidth,
  },
  footActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    paddingTop: 18,
  },
  footKey: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 4,
    paddingHorizontal: 14,
    borderRadius: radii.full,
    borderWidth: 1,
  },
  footPreviewRow: {
    minHeight: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  scrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  panel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: radii.sheet,
    borderTopRightRadius: radii.sheet,
    paddingTop: 2,
    maxHeight: '68%',
  },
  panelHairline: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 18,
  },
  panelHead: {
    paddingHorizontal: 22,
    paddingTop: 16,
    paddingBottom: 10,
  },
  panelHairlineInner: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 22,
    marginVertical: 14,
  },
  tocList: {
    flexGrow: 0,
  },
  tocContent: {
    paddingHorizontal: 10,
    paddingBottom: 8,
  },
  tocRow: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    paddingHorizontal: 12,
    borderRadius: radii.well,
  },
  paperSection: {
    rowGap: 10,
  },
  paperHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 10,
    paddingHorizontal: 22,
  },
  followAppPill: {
    minWidth: TOUCH,
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  paperRow: {
    flexDirection: 'row',
    columnGap: 10,
    paddingHorizontal: 22,
  },
  paperKey: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
    paddingHorizontal: 12,
    borderRadius: radii.full,
  },
  paperSwatch: {
    width: 22,
    height: 22,
    borderRadius: radii.full,
    borderWidth: 1.5,
  },
  fontRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 10,
    paddingHorizontal: 22,
  },
  fontControls: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
  },
  fontKey: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  defaultKey: {
    minWidth: TOUCH,
    height: 32,
    paddingHorizontal: 12,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  appearanceScroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  bodyFontControls: {
    paddingHorizontal: 22,
    rowGap: 8,
  },
  bodyFontHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 8,
  },
  bodyFontOptions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  bodyFontPill: {
    minWidth: TOUCH,
    minHeight: TOUCH,
    maxWidth: '100%',
    flexShrink: 1,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    borderWidth: StyleSheet.hairlineWidth,
  },
  customFontPair: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: 210,
  },
  deleteBodyFont: {
    width: TOUCH,
    height: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  resetRow: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    paddingHorizontal: 22,
    paddingBottom: 6,
  },
  evidenceBar: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
    paddingHorizontal: BODY_PADDING_H,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  evidenceBarBody: {
    flex: 1,
    rowGap: 2,
  },
  evidenceBarTitle: {
    fontSize: 13.5,
    lineHeight: 19,
    fontWeight: '600',
  },
  evidenceBarMeta: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  paragraphGap: {},
  paragraphPressed: {
    opacity: 0.86,
  },
  paragraphWrap: {
    position: 'relative',
  },
  paragraphMarker: {
    position: 'absolute',
    left: -12,
    top: 4,
    bottom: 4,
    width: 3,
    borderRadius: 2,
  },
  paragraphBody: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginHorizontal: -10,
  },
  evidenceLabel: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: '700',
    letterSpacing: 1.1,
    marginBottom: 6,
  },
  evidenceQuote: {
    fontSize: 12.5,
    lineHeight: 18,
    marginTop: 8,
  },
  noteBubble: {
    marginTop: 8,
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 12,
    paddingVertical: 9,
    rowGap: 3,
  },
  peerNoteBubble: {
    marginTop: 6,
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 12,
    paddingVertical: 8,
    rowGap: 3,
  },
  noteEyebrow: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  noteText: {
    fontSize: 13,
    lineHeight: 19,
  },
  chapterEyebrowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  chapterNotesKey: {
    minHeight: 32,
    minWidth: TOUCH,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  summaryHint: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginTop: 14,
  },
  summaryHintBody: {
    flex: 1,
    rowGap: 2,
  },
  summaryHintDismiss: {
    minHeight: 32,
    minWidth: 40,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.7,
  },
});

/** 只读导出的辅助函数：宿主 / 测试可复用同一字号口径。 */
export {
  READER_FONT_DEFAULT as FONT_DEFAULT,
  READER_FONT_MAX as FONT_MAX,
  READER_FONT_MIN as FONT_MIN,
  clampReaderFontSize,
  stepReaderFontSize,
};
