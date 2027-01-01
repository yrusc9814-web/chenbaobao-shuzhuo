/**
 * 阅读器离线听书 UI 组件（VAN-431）。
 *
 * 集中实现：
 * - `ReaderAudioKey`：顶栏耳机入口键（48dp 热区 + 36dp 视觉圆，描边恒定）；
 * - `ReaderTtsMiniBar`：阅读器底部极简播控条；
 * - `ReaderTtsFollowPill`：滚动模式防劫持「回到朗读位置」浮标；
 * - `ReaderTtsPanel`：底部听书控制面板（主播控 / 语速 / 定时关闭 / 音色管理 / 退出）。
 *
 * 红线：
 * - 颜色全部沿用阅读器三档护眼纸色（paper / ink / ink2 / hairline）；
 * - 零阴影、零模糊、零渐变；图标全部来自 `lucide-react-native`（绝不使用 emoji）；
 * - 所有可点热区 `>= 48×48dp`；称号为平级 `Pressable`，绝不嵌套；
 * - 描边宽度恒定（只切换 `borderColor` / `backgroundColor`）。
 */
import type { ReactElement } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import type { LucideIcon } from 'lucide-react-native';
import {
  ChevronUp,
  Download,
  Headphones,
  Pause,
  Play,
  RotateCw,
  SkipBack,
  SkipForward,
  Trash2,
  Volume2,
  X,
} from 'lucide-react-native';

import { darkColors, radii, SansText } from '../theme';
import type { ReaderPaperTheme } from '../theme';
import type {
  TtsPlaybackState,
  TtsSleepTimerPreset,
  TtsSpeed,
  TtsVoiceId,
  TtsVoiceStatus,
} from '../../modules/glint-tts/src';
import { TTS_VOICES } from '../tts/tts-voices';

/** 极简播控条内容区高度（dp，不含底部安全区）。 */
export const TTS_MINI_BAR_HEIGHT = 64;
/** 最小触控热区（dp）。 */
const TTS_TOUCH = 48;

/** 语速档位选项。 */
export const TTS_SPEED_OPTIONS: readonly { readonly value: TtsSpeed; readonly label: string }[] =
  Object.freeze([
    { value: 0.8, label: '0.8x' },
    { value: 1.0, label: '1.0x' },
    { value: 1.2, label: '1.2x' },
    { value: 1.5, label: '1.5x' },
  ]);

/** 定时关闭选项（`minutes` 仅对分钟档位有效）。 */
export const TTS_SLEEP_TIMER_OPTIONS: readonly {
  readonly value: TtsSleepTimerPreset;
  readonly label: string;
  readonly minutes: number;
}[] = Object.freeze([
  { value: 'off', label: '关闭', minutes: 0 },
  { value: '15m', label: '15 分', minutes: 15 },
  { value: '30m', label: '30 分', minutes: 30 },
  { value: '45m', label: '45 分', minutes: 45 },
  { value: '60m', label: '60 分', minutes: 60 },
  { value: 'end_of_chapter', label: '播完本章', minutes: 0 },
]);

/** 单个音色的下载进度态（由阅读器维护）。 */
export interface TtsVoiceDownloadState {
  readonly downloading: boolean;
  readonly percent: number;
  readonly error: string | null;
}

/** 缺省下载态（三个音色全部空闲）。 */
export const EMPTY_TTS_DOWNLOADS: Readonly<Record<TtsVoiceId, TtsVoiceDownloadState>> =
  Object.freeze({
    suqing: Object.freeze({ downloading: false, percent: 0, error: null }),
    linxi: Object.freeze({ downloading: false, percent: 0, error: null }),
    luchuan: Object.freeze({ downloading: false, percent: 0, error: null }),
  });

function resolveWarningColor(theme: ReaderPaperTheme): string {
  return theme.key === 'night' ? darkColors.warning : theme.evidenceInk;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatSpeedLabel(speed: TtsSpeed): string {
  return `${speed.toFixed(1)}x`;
}

/* ------------------------------------------------------------------ */
/* 顶栏耳机入口键                                                        */
/* ------------------------------------------------------------------ */

export interface ReaderAudioKeyProps {
  readonly theme: ReaderPaperTheme;
  /** 听书进行中或控制面板展开时高亮。 */
  readonly active: boolean;
  readonly accessibilityLabel: string;
  readonly onPress: () => void;
}

/** 顶栏耳机入口键：48dp 热区 + 36dp 视觉圆，描边宽度恒定。 */
export function ReaderAudioKey({
  theme,
  active,
  accessibilityLabel,
  onPress,
}: ReaderAudioKeyProps): ReactElement {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: active }}
      style={({ pressed }) => [styles.audioKeyHit, pressed ? styles.pressed : null]}
    >
      <View
        style={[
          styles.audioKeyCircle,
          {
            borderColor: active ? theme.ink : theme.hairline,
            backgroundColor: active ? theme.ink : 'transparent',
          },
        ]}
      >
        <Headphones size={17} strokeWidth={1.9} color={active ? theme.paper : theme.ink} />
      </View>
    </Pressable>
  );
}

/* ------------------------------------------------------------------ */
/* 底部极简播控条                                                        */
/* ------------------------------------------------------------------ */

export interface ReaderTtsMiniBarProps {
  readonly theme: ReaderPaperTheme;
  readonly insetsBottom: number;
  readonly state: TtsPlaybackState;
  readonly voiceName: string;
  readonly speed: TtsSpeed;
  /** 定时关闭副行文案（如「定时关闭 14 分」「播完本章停止」）；null 显示默认提示。 */
  readonly sleepLabel: string | null;
  readonly onOpenPanel: () => void;
  readonly onTogglePlay: () => void;
  readonly onNext: () => void;
  readonly onExit: () => void;
}

/** 阅读器底部极简播控条：左侧信息区 + 右侧平级操作键。 */
export function ReaderTtsMiniBar({
  theme,
  insetsBottom,
  state,
  voiceName,
  speed,
  sleepLabel,
  onOpenPanel,
  onTogglePlay,
  onNext,
  onExit,
}: ReaderTtsMiniBarProps): ReactElement {
  const playing = state === 'playing';
  const loading = state === 'loading';
  const isError = state === 'error';
  const canStepSentence = playing || state === 'paused';
  const warningColor = resolveWarningColor(theme);
  const statusText =
    loading
      ? '正在准备朗读…'
      : state === 'playing'
        ? `正在朗读 · ${voiceName} · ${formatSpeedLabel(speed)}`
        : isError
          ? '朗读中断 · 点此重试'
          : `已暂停 · ${voiceName} · ${formatSpeedLabel(speed)}`;
  const toggleLabel = loading
    ? '正在准备朗读'
    : playing
      ? '暂停朗读'
      : state === 'paused'
        ? '继续朗读'
        : '重新开始朗读';
  const hintText = isError
    ? '点此重新开始朗读'
    : sleepLabel !== null
      ? sleepLabel
      : '点此调整音色与语速';
  return (
    <View style={[styles.miniBar, { backgroundColor: theme.paper, paddingBottom: insetsBottom }]}>
      <View style={[styles.miniBarHairline, { backgroundColor: theme.hairline }]} />
      <View style={styles.miniBarRow}>
        <Pressable
          onPress={isError ? onTogglePlay : onOpenPanel}
          accessibilityRole="button"
          accessibilityLabel={isError ? '重新开始朗读' : '打开听书控制'}
          style={({ pressed }) => [styles.miniBarInfo, pressed ? styles.pressed : null]}
        >
          <Volume2 size={18} strokeWidth={1.9} color={isError ? warningColor : theme.ink} />
          <View style={styles.miniBarTextCol}>
            <SansText
              numberOfLines={1}
              style={{
                fontSize: 13,
                lineHeight: 18,
                fontWeight: '600',
                color: isError ? warningColor : theme.ink,
              }}
            >
              {statusText}
            </SansText>
            <SansText numberOfLines={1} style={{ fontSize: 11.5, lineHeight: 15, color: theme.ink2 }}>
              {hintText}
            </SansText>
          </View>
        </Pressable>
        <Pressable
          onPress={onTogglePlay}
          disabled={loading}
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          accessibilityState={{ disabled: loading }}
          style={({ pressed }) => [styles.miniBarKey, pressed ? styles.pressed : null]}
        >
          {playing ? (
            <Pause size={20} strokeWidth={1.9} color={theme.ink} />
          ) : (
            <Play size={20} strokeWidth={1.9} color={theme.ink} />
          )}
        </Pressable>
        <Pressable
          onPress={onNext}
          disabled={!canStepSentence}
          accessibilityRole="button"
          accessibilityLabel="下一句"
          accessibilityState={{ disabled: !canStepSentence }}
          style={({ pressed }) => [styles.miniBarKey, pressed ? styles.pressed : null]}
        >
          <SkipForward size={20} strokeWidth={1.9} color={canStepSentence ? theme.ink : theme.ink2} />
        </Pressable>
        <Pressable
          onPress={onExit}
          accessibilityRole="button"
          accessibilityLabel="退出听书"
          style={({ pressed }) => [styles.miniBarKey, pressed ? styles.pressed : null]}
        >
          <X size={20} strokeWidth={1.9} color={theme.ink2} />
        </Pressable>
      </View>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* 滚动模式防劫持浮标                                                    */
/* ------------------------------------------------------------------ */

export interface ReaderTtsFollowPillProps {
  readonly theme: ReaderPaperTheme;
  readonly bottomOffset: number;
  readonly onPress: () => void;
}

/** 「回到朗读位置」浮标：手动翻看暂停跟随期间显示在播控条上方。 */
export function ReaderTtsFollowPill({
  theme,
  bottomOffset,
  onPress,
}: ReaderTtsFollowPillProps): ReactElement {
  return (
    <View pointerEvents="box-none" style={[styles.followPillWrap, { bottom: bottomOffset }]}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel="回到朗读位置"
        style={({ pressed }) => [
          styles.followPill,
          { backgroundColor: theme.ink, borderColor: theme.ink },
          pressed ? styles.pressed : null,
        ]}
      >
        <ChevronUp size={16} strokeWidth={1.9} color={theme.paper} />
        <SansText style={{ fontSize: 13, lineHeight: 17, fontWeight: '600', color: theme.paper }}>
          回到朗读位置
        </SansText>
      </Pressable>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* 音色行右侧独立动作键                                                  */
/* ------------------------------------------------------------------ */

function VoiceActionKey({
  theme,
  icon,
  label,
  onPress,
}: {
  readonly theme: ReaderPaperTheme;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onPress: () => void;
}): ReactElement {
  const IconGlyph = icon;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.voiceActionKey,
        { borderColor: theme.hairline },
        pressed ? styles.pressed : null,
      ]}
    >
      <IconGlyph size={16} strokeWidth={1.9} color={theme.ink} />
    </Pressable>
  );
}

/* ------------------------------------------------------------------ */
/* 底部听书控制面板                                                      */
/* ------------------------------------------------------------------ */

export interface ReaderTtsPanelProps {
  readonly theme: ReaderPaperTheme;
  readonly insetsBottom: number;
  readonly bookTitle: string;
  readonly chapterLabel: string;
  readonly state: TtsPlaybackState;
  readonly voiceId: TtsVoiceId;
  readonly speed: TtsSpeed;
  readonly sleepTimer: TtsSleepTimerPreset;
  /** 分钟定时倒计时剩余文案（如「剩余 14 分」）；无则 null。 */
  readonly sleepRemainingLabel: string | null;
  readonly voiceStatuses: readonly TtsVoiceStatus[];
  readonly downloads: Readonly<Record<TtsVoiceId, TtsVoiceDownloadState>>;
  readonly onPrev: () => void;
  readonly onTogglePlay: () => void;
  readonly onNext: () => void;
  readonly onSelectSpeed: (speed: TtsSpeed) => void;
  readonly onSelectSleepTimer: (preset: TtsSleepTimerPreset) => void;
  readonly onSelectVoice: (voiceId: TtsVoiceId) => void;
  readonly onDownloadVoice: (voiceId: TtsVoiceId) => void;
  readonly onCancelDownload: (voiceId: TtsVoiceId) => void;
  readonly onDeleteVoice: (voiceId: TtsVoiceId) => void;
  readonly onExitTts: () => void;
  /** 当前阅读页是否已手动脱离正在朗读的章节。 */
  readonly detached?: boolean;
  /** 脱离态一键跳回正在朗读的章节。 */
  readonly onJumpToPlayingChapter?: () => void;
  /** 脱离态改从当前正在阅读的章节开始朗读。 */
  readonly onStartHere?: () => void;
}

/** 底部听书控制面板：主播控 / 语速 / 定时关闭 / 音色管理 / 显式退出。 */
export function ReaderTtsPanel({
  theme,
  insetsBottom,
  bookTitle,
  chapterLabel,
  state,
  voiceId,
  speed,
  sleepTimer,
  sleepRemainingLabel,
  voiceStatuses,
  downloads,
  onPrev,
  onTogglePlay,
  onNext,
  onSelectSpeed,
  onSelectSleepTimer,
  onSelectVoice,
  onDownloadVoice,
  onCancelDownload,
  onDeleteVoice,
  onExitTts,
  detached,
  onJumpToPlayingChapter,
  onStartHere,
}: ReaderTtsPanelProps): ReactElement {
  const playing = state === 'playing';
  const loading = state === 'loading';
  const canStepSentence = playing || state === 'paused';
  const hasActiveTtsSession = playing || state === 'paused' || loading;
  const detachedCaption = playing
    ? '正在看其他章节，后台仍在继续朗读'
    : loading
      ? '正在看其他章节，正在准备朗读'
      : '正在看其他章节，朗读已暂停';
  const mainPlayLabel = loading
    ? '正在准备朗读'
    : playing
      ? '暂停朗读'
      : '开始或继续朗读';
  const warningColor = resolveWarningColor(theme);
  return (
    <View
      style={[
        styles.panel,
        { backgroundColor: theme.paper, paddingBottom: Math.max(16, insetsBottom) },
      ]}
    >
      <View style={[styles.panelHairline, { backgroundColor: theme.hairline }]} />
      <View style={styles.panelHead}>
        <SansText style={{ fontSize: 13, lineHeight: 17, fontWeight: '600', color: theme.ink2 }}>
          离线听书
        </SansText>
        <SansText
          numberOfLines={1}
          style={{ fontSize: 12, lineHeight: 16, color: theme.ink2, marginTop: 2 }}
        >
          {`${bookTitle} · ${chapterLabel}`}
        </SansText>
        {state === 'error' ? (
          <SansText
            numberOfLines={1}
            style={{ fontSize: 12, lineHeight: 16, color: warningColor, marginTop: 4 }}
          >
            朗读中断，点下方播放键重试
          </SansText>
        ) : null}
      </View>
      <ScrollView
        style={styles.panelScroll}
        contentContainerStyle={styles.panelScrollContent}
        showsVerticalScrollIndicator={false}
      >
        {detached === true &&
        hasActiveTtsSession &&
        (onJumpToPlayingChapter !== undefined || onStartHere !== undefined) ? (
          <View
            style={[
              styles.detachedBanner,
              { borderColor: theme.hairline, backgroundColor: theme.paper },
            ]}
          >
            <SansText style={{ fontSize: 12, lineHeight: 16, color: theme.ink2 }}>
              {detachedCaption}
            </SansText>
            <View style={styles.detachedActions}>
              {onJumpToPlayingChapter !== undefined ? (
                <Pressable
                  onPress={onJumpToPlayingChapter}
                  accessibilityRole="button"
                  accessibilityLabel="回到正在朗读的章节"
                  style={({ pressed }) => [
                    styles.detachedButton,
                    { backgroundColor: theme.ink, borderColor: theme.ink },
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <SansText
                    style={{ fontSize: 13, lineHeight: 18, fontWeight: '600', color: theme.paper }}
                  >
                    回到朗读章
                  </SansText>
                </Pressable>
              ) : null}
              {onStartHere !== undefined ? (
                <Pressable
                  onPress={onStartHere}
                  accessibilityRole="button"
                  accessibilityLabel="改从当前阅读章节开始朗读"
                  style={({ pressed }) => [
                    styles.detachedButton,
                    { backgroundColor: theme.paper, borderColor: theme.hairline },
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <SansText
                    style={{ fontSize: 13, lineHeight: 18, fontWeight: '600', color: theme.ink }}
                  >
                    改听本章
                  </SansText>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
        <View style={styles.transportRow}>
          <Pressable
            onPress={onPrev}
            disabled={!canStepSentence}
            accessibilityRole="button"
            accessibilityLabel="上一句"
            accessibilityState={{ disabled: !canStepSentence }}
            style={({ pressed }) => [
              styles.transportKey,
              { borderColor: theme.hairline },
              pressed ? styles.pressed : null,
            ]}
          >
            <SkipBack
              size={19}
              strokeWidth={1.9}
              color={canStepSentence ? theme.ink : theme.ink2}
            />
          </Pressable>
          <Pressable
            onPress={onTogglePlay}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel={mainPlayLabel}
            accessibilityState={{ disabled: loading }}
            style={({ pressed }) => [styles.transportMainHit, pressed ? styles.pressed : null]}
          >
            <View style={[styles.transportMainCircle, { backgroundColor: theme.ink }]}>
              {playing ? (
                <Pause size={22} strokeWidth={2} color={theme.paper} />
              ) : (
                <Play size={22} strokeWidth={2} color={theme.paper} />
              )}
            </View>
          </Pressable>
          <Pressable
            onPress={onNext}
            disabled={!canStepSentence}
            accessibilityRole="button"
            accessibilityLabel="下一句"
            accessibilityState={{ disabled: !canStepSentence }}
            style={({ pressed }) => [
              styles.transportKey,
              { borderColor: theme.hairline },
              pressed ? styles.pressed : null,
            ]}
          >
            <SkipForward
              size={19}
              strokeWidth={1.9}
              color={canStepSentence ? theme.ink : theme.ink2}
            />
          </Pressable>
        </View>

        <View style={styles.section}>
          <SansText style={[styles.sectionTitle, { color: theme.ink2 }]}>语速</SansText>
          <View style={styles.optionRow}>
            {TTS_SPEED_OPTIONS.map((option) => {
              const selected = option.value === speed;
              return (
                <Pressable
                  key={option.label}
                  onPress={() => {
                    onSelectSpeed(option.value);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`语速 ${option.label}`}
                  accessibilityState={{ selected }}
                  style={({ pressed }) => [
                    styles.optionPill,
                    {
                      borderColor: selected ? theme.ink : theme.hairline,
                      backgroundColor: selected ? theme.ink : theme.paper,
                    },
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <SansText
                    style={{
                      fontSize: 13,
                      lineHeight: 18,
                      color: selected ? theme.paper : theme.ink,
                    }}
                  >
                    {option.label}
                  </SansText>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.section}>
          <View style={styles.sectionHeadRow}>
            <SansText style={[styles.sectionTitle, { color: theme.ink2 }]}>定时关闭</SansText>
            {sleepRemainingLabel !== null ? (
              <SansText style={[styles.sectionTitle, { color: theme.ink }]}>
                {sleepRemainingLabel}
              </SansText>
            ) : null}
          </View>
          <View style={styles.optionRow}>
            {TTS_SLEEP_TIMER_OPTIONS.map((option) => {
              const selected = option.value === sleepTimer;
              // 无活跃会话时：非「关闭」选项只切换为次级墨色降权（绝不降透明，保证 WCAG AA 对比度）。
              const dimmed = !hasActiveTtsSession && option.value !== 'off';
              return (
                <Pressable
                  key={option.value}
                  onPress={() => {
                    onSelectSleepTimer(option.value);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`定时关闭 ${option.label}`}
                  accessibilityState={{ selected }}
                  style={({ pressed }) => [
                    styles.optionPill,
                    {
                      borderColor: selected ? theme.ink : theme.hairline,
                      backgroundColor: selected ? theme.ink : theme.paper,
                    },
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <SansText
                    style={{
                      fontSize: 13,
                      lineHeight: 18,
                      color: selected ? theme.paper : dimmed ? theme.ink2 : theme.ink,
                    }}
                  >
                    {option.label}
                  </SansText>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.section}>
          <SansText style={[styles.sectionTitle, { color: theme.ink2 }]}>音色管理</SansText>
          <View style={styles.voiceList}>
            {TTS_VOICES.map((spec) => {
              const status = voiceStatuses.find((item) => item.voiceId === spec.voiceId);
              const download = downloads[spec.voiceId] ?? EMPTY_TTS_DOWNLOADS[spec.voiceId];
              const downloading = download.downloading || status?.downloading === true;
              const installed = spec.isBundled ? true : status?.installed === true;
              const hasError =
                !installed &&
                !downloading &&
                ((download.error !== null && download.error.length > 0) ||
                  (typeof status?.error === 'string' && status.error.length > 0));
              const rawPercent = download.downloading
                ? download.percent
                : typeof status?.progress === 'number'
                  ? status.progress <= 1
                    ? status.progress * 100
                    : status.progress
                  : download.percent;
              const percent = clampPercent(rawPercent);
              const selected = voiceId === spec.voiceId;
              const voiceAccessibilityLabel = downloading
                ? `正在下载${spec.name} ${percent}%`
                : !installed && hasError
                  ? `重试下载${spec.name}`
                  : !installed
                    ? `下载音色${spec.name}`
                    : `选择音色${spec.name}`;
              const subtitle =
                installed && !spec.isBundled
                  ? `${spec.name} · 已下载`
                  : `${spec.name} · ${spec.label}`;
              const foreground = selected ? theme.paper : theme.ink;
              const secondary = selected ? theme.paper : theme.ink2;
              return (
                <View key={spec.voiceId} style={styles.voiceRow}>
                  <Pressable
                    onPress={() => {
                      onSelectVoice(spec.voiceId);
                    }}
                    disabled={downloading}
                    accessibilityRole="button"
                    accessibilityLabel={voiceAccessibilityLabel}
                    accessibilityState={{ selected, disabled: downloading }}
                    style={({ pressed }) => [
                      styles.voiceMain,
                      {
                        borderColor: selected ? theme.ink : theme.hairline,
                        backgroundColor: selected ? theme.ink : theme.paper,
                      },
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    <View style={styles.voiceTextCol}>
                      <SansText
                        numberOfLines={1}
                        style={{
                          fontSize: 13.5,
                          lineHeight: 18,
                          fontWeight: '600',
                          color: foreground,
                        }}
                      >
                        {subtitle}
                      </SansText>
                      {downloading ? (
                        <>
                          <SansText style={{ fontSize: 11.5, lineHeight: 15, color: secondary }}>
                            {`正在下载 ${percent}%`}
                          </SansText>
                          <View
                            style={[
                              styles.progressTrack,
                              { backgroundColor: selected ? theme.ink2 : theme.hairline },
                            ]}
                          >
                            <View
                              style={[
                                styles.progressFill,
                                {
                                  flex: Math.max(0, percent),
                                  backgroundColor: selected ? theme.paper : theme.ink,
                                },
                              ]}
                            />
                            <View style={{ flex: Math.max(0, 100 - percent) }} />
                          </View>
                        </>
                      ) : hasError ? (
                        <SansText
                          numberOfLines={1}
                          style={{
                            fontSize: 11.5,
                            lineHeight: 15,
                            color: selected ? theme.paper : warningColor,
                          }}
                        >
                          下载没有成功，请重试
                        </SansText>
                      ) : null}
                    </View>
                  </Pressable>
                  {spec.isBundled ? null : downloading ? (
                    <VoiceActionKey
                      theme={theme}
                      icon={X}
                      label={`取消下载${spec.name}`}
                      onPress={() => {
                        onCancelDownload(spec.voiceId);
                      }}
                    />
                  ) : !installed && hasError ? (
                    <VoiceActionKey
                      theme={theme}
                      icon={RotateCw}
                      label={`重试下载${spec.name}`}
                      onPress={() => {
                        onDownloadVoice(spec.voiceId);
                      }}
                    />
                  ) : !installed ? (
                    <VoiceActionKey
                      theme={theme}
                      icon={Download}
                      label={`下载音色${spec.name}`}
                      onPress={() => {
                        onDownloadVoice(spec.voiceId);
                      }}
                    />
                  ) : (
                    <VoiceActionKey
                      theme={theme}
                      icon={Trash2}
                      label={`删除音色${spec.name}`}
                      onPress={() => {
                        onDeleteVoice(spec.voiceId);
                      }}
                    />
                  )}
                </View>
              );
            })}
          </View>
        </View>
      </ScrollView>
      <View style={[styles.exitHairline, { backgroundColor: theme.hairline }]} />
      <Pressable
        onPress={onExitTts}
        accessibilityRole="button"
        accessibilityLabel="退出听书"
        style={({ pressed }) => [styles.exitRow, pressed ? styles.pressed : null]}
      >
        <View style={styles.exitTextCol}>
          <SansText style={{ fontSize: 13.5, lineHeight: 18, fontWeight: '600', color: theme.ink }}>
            退出听书
          </SansText>
          <SansText style={{ fontSize: 11.5, lineHeight: 15, color: theme.ink2 }}>
            停止后台播音并关闭通知栏控制
          </SansText>
        </View>
        <X size={16} strokeWidth={1.9} color={theme.ink2} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  pressed: {
    opacity: 0.7,
  },
  audioKeyHit: {
    width: TTS_TOUCH,
    height: TTS_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  audioKeyCircle: {
    width: 36,
    height: 36,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 4,
  },
  miniBarHairline: {
    height: StyleSheet.hairlineWidth,
  },
  miniBarRow: {
    height: TTS_MINI_BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    columnGap: 2,
  },
  miniBarInfo: {
    flex: 1,
    minHeight: TTS_TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    paddingHorizontal: 4,
  },
  miniBarTextCol: {
    flex: 1,
    rowGap: 2,
  },
  miniBarKey: {
    width: TTS_TOUCH,
    height: TTS_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  followPillWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 5,
  },
  followPill: {
    minHeight: TTS_TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
    paddingHorizontal: 16,
    borderRadius: radii.full,
    borderWidth: 1,
  },
  panel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: radii.sheet,
    borderTopRightRadius: radii.sheet,
    maxHeight: '72%',
  },
  panelHairline: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 18,
  },
  panelHead: {
    paddingHorizontal: 22,
    paddingTop: 14,
    paddingBottom: 10,
  },
  panelScroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  panelScrollContent: {
    paddingBottom: 8,
  },
  detachedBanner: {
    borderWidth: 1,
    borderRadius: radii.well,
    marginHorizontal: 22,
    marginTop: 4,
    marginBottom: 4,
    padding: 12,
    rowGap: 8,
  },
  detachedActions: {
    flexDirection: 'row',
    columnGap: 8,
  },
  detachedButton: {
    flex: 1,
    minHeight: TTS_TOUCH,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  transportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    columnGap: 18,
    paddingHorizontal: 22,
    paddingVertical: 10,
  },
  transportKey: {
    width: TTS_TOUCH,
    height: TTS_TOUCH,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  transportMainHit: {
    width: TTS_TOUCH + 12,
    height: 52,
    alignItems: 'center',
    justifyContent: 'center',
  },
  transportMainCircle: {
    width: 52,
    height: 52,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  section: {
    paddingHorizontal: 22,
    paddingTop: 12,
    rowGap: 8,
  },
  sectionHeadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 10,
  },
  sectionTitle: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  optionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  optionPill: {
    minWidth: TTS_TOUCH,
    minHeight: TTS_TOUCH,
    paddingHorizontal: 12,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voiceList: {
    rowGap: 8,
  },
  voiceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
  },
  voiceMain: {
    flex: 1,
    minHeight: TTS_TOUCH,
    borderRadius: radii.well,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    justifyContent: 'center',
  },
  voiceTextCol: {
    rowGap: 3,
  },
  progressTrack: {
    height: 3,
    borderRadius: 2,
    overflow: 'hidden',
    flexDirection: 'row',
  },
  progressFill: {
    height: 3,
    borderRadius: 2,
  },
  voiceActionKey: {
    width: TTS_TOUCH,
    height: TTS_TOUCH,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  exitHairline: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 22,
    marginTop: 8,
  },
  exitRow: {
    minHeight: TTS_TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    paddingHorizontal: 22,
    paddingVertical: 10,
  },
  exitTextCol: {
    flex: 1,
    rowGap: 2,
  },
});
