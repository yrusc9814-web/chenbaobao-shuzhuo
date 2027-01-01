/**
 * Glint 朗读原生模块的 TS 封装（VAN-429）。
 *
 * 原生模块名：`GlintTts`（Android：com.glint.tts.GlintTtsModule）。
 * 所有导出函数在非 Android、模块未加载或 Node 单测环境下都安全降级，
 * 绝不向调用方抛错；原生事件订阅不可用时返回 no-op 订阅器。
 */

/** 可用音色标识。 */
export type TtsVoiceId = 'suqing' | 'linxi' | 'luchuan';

/** 朗读语速档位。 */
export type TtsSpeed = 0.8 | 1.0 | 1.2 | 1.5;

/** 定时关闭预设。 */
export type TtsSleepTimerPreset = 'off' | '15m' | '30m' | '45m' | '60m' | 'end_of_chapter';

/** 朗读播放状态。 */
export type TtsPlaybackState = 'idle' | 'loading' | 'playing' | 'paused' | 'stopped' | 'error';

/** 单个音色的安装状态。 */
export interface TtsVoiceStatus {
  readonly voiceId: TtsVoiceId;
  readonly installed: boolean;
  readonly bundled: boolean;
  readonly sizeBytes: number;
  readonly displayName?: string;
  readonly fileBytes?: number;
  readonly downloading?: boolean;
  readonly progress?: number;
  readonly error?: string | null;
  /** 原生状态枚举（如 not_installed / downloading / installed / error），可选。 */
  readonly status?: string;
}

/** 删除音色结果。 */
export interface TtsVoiceDeleteResult {
  readonly voiceId: TtsVoiceId;
  readonly deleted: boolean;
  /** 删除当前在用音色时回退到的音色（否则为 null）。 */
  readonly fallbackVoiceId?: TtsVoiceId | null;
  /** 删除被拒绝时的明确错误说明（如默认音色加载失败）。 */
  readonly error?: string | null;
}

/** 下载音色结果。 */
export interface TtsVoiceDownloadResult {
  readonly voiceId: TtsVoiceId;
  readonly success: boolean;
  /** installed / cancelled / failed / unavailable 等。 */
  readonly status: string;
  readonly installed?: boolean;
  readonly sizeBytes?: number;
  readonly fileBytes?: number;
  readonly sha256?: string;
  readonly error?: string | null;
}

/** 静态分句结果。 */
export interface TtsSplitSentence {
  readonly index: number;
  readonly text: string;
  readonly utf16Start: number;
  readonly utf16End: number;
}

/** 逐词时间片。 */
export interface TtsTimingSpan {
  readonly sentenceIndex: number;
  readonly utf16Start: number;
  readonly utf16End: number;
  readonly startMs: number;
  readonly endMs: number;
}

/** 播放进度事件。 */
export interface TtsProgressEvent {
  readonly bookId: string;
  readonly chapterSlot: number;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly sentenceUtf16Start: number;
  readonly sentenceUtf16End: number;
  readonly wordUtf16Start: number;
  readonly wordUtf16End: number;
  readonly sentenceIndex: number;
  readonly playing: boolean;
  readonly positionMs: number;
  readonly sentencePlayedMs?: number;
  readonly sentenceDurationMs?: number;
  readonly queueIndex?: number;
  readonly totalSentences?: number;
  readonly playbackSessionId?: number;
}

/** 播放状态变化事件。 */
export interface TtsStateChangedEvent {
  readonly state: TtsPlaybackState;
  readonly bookId?: string | null;
  readonly bookTitle?: string | null;
  readonly chapterIndex?: number | null;
  readonly chapterSlot?: number | null;
  readonly chapterTitle?: string | null;
  readonly voiceId?: TtsVoiceId | null;
  readonly speed?: number | null;
  readonly error?: string | null;
  readonly sleepTimerMode?: TtsSleepTimerPreset | null;
  readonly sleepTimerRemainingMs?: number | null;
  readonly playbackSessionId?: number;
}

/** 章节播放完成事件。 */
export interface TtsChapterCompletedEvent {
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly chapterSlot: number;
  readonly stoppedBySleepTimer: boolean;
  readonly playbackSessionId?: number;
}

/** 音色下载进度事件。 */
export interface TtsVoiceDownloadProgressEvent {
  readonly voiceId: TtsVoiceId;
  readonly status: string;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly progress: number;
  readonly source: string;
}

/** 朗读错误事件。 */
export interface TtsErrorEvent {
  readonly code: string;
  readonly message: string;
  readonly bookId?: string | null;
  readonly voiceId?: TtsVoiceId | null;
  readonly playbackSessionId?: number;
}

/** 定时关闭触发事件。 */
export interface TtsSleepTimerFinishedEvent {
  readonly mode: TtsSleepTimerPreset;
  readonly bookId?: string | null;
  readonly chapterIndex?: number | null;
  readonly playbackSessionId?: number;
}

/** 播放载荷中的单个段落。 */
export interface TtsPlaybackParagraph {
  readonly paragraphIndex: number;
  readonly text: string;
}

/** 启动播放的完整载荷。 */
export interface TtsPlaybackPayload {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapterIndex: number;
  readonly chapterSlot: number;
  readonly chapterTitle: string;
  readonly paragraphs: readonly TtsPlaybackParagraph[];
  readonly startParagraphIndex: number;
  readonly startUtf16Offset: number;
  readonly voiceId: TtsVoiceId;
  readonly speed: TtsSpeed;
  readonly sleepTimerMode: TtsSleepTimerPreset;
  readonly sleepTimerMinutes: number;
  /** 跨章续播标记：true 时原生绝不重启已到期的分钟定时。 */
  readonly isChapterContinuation?: boolean;
  /** 续播来源会话号：原生只接受与当前会话一致的续播请求（同一会话最多认领一次）。 */
  readonly expectedPlaybackSessionId?: number;
  /** 续播来源章节号：原生只接受当前章尾宽限期所属章节的续播请求。 */
  readonly expectedSourceChapterIndex?: number;
}

/** 播放状态快照（供界面重建/恢复进度）。 */
export interface TtsPlaybackSnapshot {
  readonly state: TtsPlaybackState;
  readonly bookId: string | null;
  readonly chapterIndex: number | null;
  readonly chapterSlot: number | null;
  readonly paragraphIndex: number;
  readonly sentenceIndex: number;
  readonly sentenceUtf16Start: number;
  readonly sentenceUtf16End: number;
  readonly positionMs: number;
  readonly voiceId: TtsVoiceId;
  readonly speed: TtsSpeed;
  readonly sleepTimerMode: TtsSleepTimerPreset;
  readonly sleepTimerMinutes: number;
  readonly bookTitle?: string | null;
  readonly chapterTitle?: string | null;
  readonly sleepTimerRemainingMs?: number;
  readonly pendingListeningSeconds?: number;
  readonly localCharOffset?: number | null;
  readonly totalSentences?: number;
  readonly queueIndex?: number;
  readonly playbackSessionId?: number;
}

/** 事件订阅句柄。 */
export interface TtsEventSubscription {
  remove(): void;
}

/** 原生事件名（需与 Kotlin 侧 `sendEvent` 名称保持一致）。 */
export const TTS_NATIVE_EVENTS = {
  progress: 'onProgress',
  stateChanged: 'onStateChanged',
  chapterCompleted: 'onChapterCompleted',
  voiceDownloadProgress: 'onVoiceDownloadProgress',
  error: 'onError',
  sleepTimerFinished: 'onSleepTimerFinished',
} as const;

/** 原生模块接口（方法名与 com.glint.tts.GlintTtsModule 对齐）。 */
export interface GlintTtsNativeModule {
  isNativeAvailable(): boolean;
  getVoiceStatuses(): TtsVoiceStatus[] | Promise<TtsVoiceStatus[]>;
  downloadVoice(voiceId: TtsVoiceId): Promise<TtsVoiceDownloadResult>;
  cancelVoiceDownload(voiceId: TtsVoiceId): boolean | Promise<boolean>;
  deleteVoice(voiceId: TtsVoiceId): Promise<TtsVoiceDeleteResult>;
  startPlayback(payload: TtsPlaybackPayload): Promise<boolean>;
  pause(): Promise<boolean>;
  resume(): Promise<boolean>;
  stop(): Promise<boolean>;
  stopIfChapterEndGrace(expectedSessionId: number, expectedChapterIndex: number): Promise<boolean>;
  nextSentence(): Promise<boolean>;
  prevSentence(): Promise<boolean>;
  seekToParagraph(paragraphIndex: number, utf16Offset: number): Promise<boolean>;
  setVoice(voiceId: TtsVoiceId): Promise<boolean>;
  setSpeed(speed: TtsSpeed, expectedSessionId?: number | null): Promise<boolean>;
  setSleepTimer(
    mode: TtsSleepTimerPreset,
    minutes: number,
    expectedSessionId?: number | null,
  ): Promise<boolean>;
  getPlaybackSnapshot(): TtsPlaybackSnapshot | null | Promise<TtsPlaybackSnapshot | null>;
  drainListeningSeconds(): number | Promise<number>;
  drainListeningSecondsByBook(): Record<string, number> | Promise<Record<string, number>>;
  restoreListeningSeconds(bookId: string, seconds: number): boolean | Promise<boolean>;
  splitSentences(text: string, maxChars?: number): TtsSplitSentence[] | Promise<TtsSplitSentence[]>;
  addListener(
    eventName: string,
    listener: (event: unknown) => void,
  ): TtsEventSubscription | (() => void) | void;
}

let cachedNativeModule: GlintTtsNativeModule | null | undefined;

function loadNativeModule(): GlintTtsNativeModule | null {
  if (cachedNativeModule !== undefined) {
    return cachedNativeModule;
  }
  cachedNativeModule = null;
  try {
    // 延迟加载 react-native：非 Android 或 Node 单测环境下不触发 RN 运行时解析。
    const reactNative = require('react-native') as { Platform?: { OS?: string } };
    if (reactNative?.Platform?.OS !== 'android') {
      return cachedNativeModule;
    }
    // 延迟加载 expo-modules-core，避免非原生 / 单测环境触发解析失败。
    const core = require('expo-modules-core') as {
      requireOptionalNativeModule?: <T>(moduleName: string) => T | null;
    };
    const requireOptionalNativeModule = core.requireOptionalNativeModule;
    if (typeof requireOptionalNativeModule === 'function') {
      cachedNativeModule =
        requireOptionalNativeModule<GlintTtsNativeModule>('GlintTts') ?? null;
    }
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return typeof error === 'string' ? error : '';
}

/** 原生朗读模块是否可用（仅 Android 且原生 `isNativeAvailable()` 返回 true）。 */
export function isGlintTtsAvailable(): boolean {
  const native = loadNativeModule();
  if (!native) {
    return false;
  }
  try {
    return native.isNativeAvailable() === true;
  } catch {
    return false;
  }
}

/** 原生模块是否已加载（不调用任何原生方法）。 */
export function isTtsModuleLinked(): boolean {
  return loadNativeModule() !== null;
}

async function callBoolean(
  work: (native: GlintTtsNativeModule) => unknown,
): Promise<boolean> {
  const native = loadNativeModule();
  if (!native) {
    return false;
  }
  try {
    return (await work(native)) === true;
  } catch {
    return false;
  }
}

/** 查询全部音色的安装状态。 */
export async function getVoiceStatuses(): Promise<TtsVoiceStatus[]> {
  const native = loadNativeModule();
  if (!native) {
    return [];
  }
  try {
    const result = await native.getVoiceStatuses();
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

/** 下载指定音色。 */
export async function downloadVoice(voiceId: TtsVoiceId): Promise<TtsVoiceDownloadResult> {
  const native = loadNativeModule();
  if (!native) {
    return { voiceId, success: false, status: 'unavailable', error: null };
  }
  try {
    const result = await native.downloadVoice(voiceId);
    if (result !== null && typeof result === 'object') {
      return result;
    }
    return { voiceId, success: false, status: 'failed', error: null };
  } catch (error) {
    return { voiceId, success: false, status: 'failed', error: toErrorMessage(error) };
  }
}

/** 取消进行中的音色下载（原生同步返回布尔值，此处统一包装为 Promise）。 */
export async function cancelVoiceDownload(voiceId: TtsVoiceId): Promise<boolean> {
  const native = loadNativeModule();
  if (!native) {
    return false;
  }
  try {
    return (await native.cancelVoiceDownload(voiceId)) === true;
  } catch {
    return false;
  }
}

/** 删除已下载的非内置音色。 */
export async function deleteVoice(voiceId: TtsVoiceId): Promise<TtsVoiceDeleteResult> {
  const native = loadNativeModule();
  if (!native) {
    return { voiceId, deleted: false };
  }
  try {
    const result = await native.deleteVoice(voiceId);
    if (result !== null && typeof result === 'object') {
      return result;
    }
    return { voiceId, deleted: false };
  } catch {
    return { voiceId, deleted: false };
  }
}

/** 启动朗读播放。 */
export async function startPlayback(payload: TtsPlaybackPayload): Promise<boolean> {
  return callBoolean((native) => native.startPlayback(payload));
}

/** 暂停朗读。 */
export async function pausePlayback(): Promise<boolean> {
  return callBoolean((native) => native.pause());
}

/** 继续朗读。 */
export async function resumePlayback(): Promise<boolean> {
  return callBoolean((native) => native.resume());
}

/** 停止朗读。 */
export async function stopPlayback(): Promise<boolean> {
  return callBoolean((native) => native.stop());
}

/**
 * 带原生原子条件的章尾宽限收尾停播：仅当原生仍处于期望会话号 + 期望章号的 5 秒宽限态时才收尾，
 * 绝不误停并发刚启动的新会话。参数非法或环境不可用时返回 false。
 */
export async function stopTtsIfChapterEndGrace(
  expectedSessionId: number,
  expectedChapterIndex: number,
): Promise<boolean> {
  if (
    typeof expectedSessionId !== 'number' ||
    !Number.isFinite(expectedSessionId) ||
    expectedSessionId <= 0 ||
    typeof expectedChapterIndex !== 'number' ||
    !Number.isFinite(expectedChapterIndex)
  ) {
    return false;
  }
  return callBoolean((native) =>
    native.stopIfChapterEndGrace(Math.floor(expectedSessionId), Math.floor(expectedChapterIndex)),
  );
}

/** 跳到下一句。 */
export async function nextTtsSentence(): Promise<boolean> {
  return callBoolean((native) => native.nextSentence());
}

/** 跳到上一句。 */
export async function prevTtsSentence(): Promise<boolean> {
  return callBoolean((native) => native.prevSentence());
}

/** 定位到指定段落与 UTF-16 偏移。 */
export async function seekToParagraph(
  paragraphIndex: number,
  utf16Offset: number,
): Promise<boolean> {
  return callBoolean((native) => native.seekToParagraph(paragraphIndex, utf16Offset));
}

/** 切换朗读音色。 */
export async function setTtsVoice(voiceId: TtsVoiceId): Promise<boolean> {
  return callBoolean((native) => native.setVoice(voiceId));
}

/** 设置朗读语速；可携带当前会话号校验，防跨书 / 过期会话控制命令。 */
export async function setTtsSpeed(
  speed: TtsSpeed,
  expectedSessionId?: number | null,
): Promise<boolean> {
  return callBoolean((native) => native.setSpeed(speed, expectedSessionId ?? null));
}

/** 设置定时关闭；可携带当前会话号校验，防跨书 / 过期会话控制命令。 */
export async function setTtsSleepTimer(
  mode: TtsSleepTimerPreset,
  minutes: number,
  expectedSessionId?: number | null,
): Promise<boolean> {
  return callBoolean((native) => native.setSleepTimer(mode, minutes, expectedSessionId ?? null));
}

/** 读取当前播放快照；不可用或返回非法空对象时返回 null。 */
export async function getTtsPlaybackSnapshot(): Promise<TtsPlaybackSnapshot | null> {
  const native = loadNativeModule();
  if (!native) {
    return null;
  }
  try {
    const snapshot = await native.getPlaybackSnapshot();
    if (snapshot === null || typeof snapshot !== 'object') {
      return null;
    }
    const state = (snapshot as { state?: unknown }).state;
    if (typeof state !== 'string' || state.length === 0) {
      return null;
    }
    return snapshot;
  } catch {
    return null;
  }
}

/** 取出并清零本次累计收听秒数（用于统计）；不可用时返回 0。 */
export async function drainTtsListeningSeconds(): Promise<number> {
  const native = loadNativeModule();
  if (!native) {
    return 0;
  }
  try {
    const seconds = await native.drainListeningSeconds();
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
      ? seconds
      : 0;
  } catch {
    return 0;
  }
}

/**
 * 逐书排空本次累计收听秒数（用于统计按真实 bookId 归属入账）；不可用时返回空对象。
 */
export async function drainTtsListeningSecondsByBook(): Promise<Record<string, number>> {
  const native = loadNativeModule();
  if (!native) {
    return {};
  }
  try {
    const result = await native.drainListeningSecondsByBook();
    if (result === null || typeof result !== 'object') {
      return {};
    }
    const normalized: Record<string, number> = {};
    for (const [bookId, seconds] of Object.entries(result)) {
      if (
        typeof bookId === 'string' &&
        bookId.length > 0 &&
        typeof seconds === 'number' &&
        Number.isFinite(seconds) &&
        seconds > 0
      ) {
        normalized[bookId] = Math.floor(seconds);
      }
    }
    return normalized;
  } catch {
    return {};
  }
}

/**
 * JS 写 SQLite 失败时把未入账秒数退回原生书桶；不可用或参数无效时返回 false。
 */
export async function restoreTtsListeningSeconds(
  bookId: string,
  seconds: number,
): Promise<boolean> {
  if (typeof bookId !== 'string' || bookId.length === 0) {
    return false;
  }
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return false;
  }
  const native = loadNativeModule();
  if (!native) {
    return false;
  }
  try {
    return (await native.restoreListeningSeconds(bookId, Math.floor(seconds))) === true;
  } catch {
    return false;
  }
}

/** 静态分句（不依赖引擎实例）；不可用时返回空数组。 */
export async function splitTtsSentences(
  text: string,
  maxChars: number = 60,
): Promise<TtsSplitSentence[]> {
  const native = loadNativeModule();
  if (!native) {
    return [];
  }
  try {
    const result = await native.splitSentences(text, maxChars);
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

function subscribe<TEvent>(
  eventName: string,
  listener: (event: TEvent) => void,
): TtsEventSubscription {
  const noop: TtsEventSubscription = { remove: () => {} };
  const native = loadNativeModule();
  if (!native || typeof native.addListener !== 'function') {
    return noop;
  }
  try {
    const subscription = native.addListener(
      eventName,
      listener as (event: unknown) => void,
    );
    if (typeof subscription === 'function') {
      const remove = subscription;
      return {
        remove: () => {
          try {
            remove();
          } catch {
            // 原生订阅已释放时静默忽略。
          }
        },
      };
    }
    if (
      subscription !== null &&
      subscription !== undefined &&
      typeof subscription === 'object' &&
      typeof subscription.remove === 'function'
    ) {
      return {
        remove: () => {
          try {
            subscription.remove();
          } catch {
            // 原生订阅已释放时静默忽略。
          }
        },
      };
    }
    return noop;
  } catch {
    return noop;
  }
}

/** 订阅播放进度事件。 */
export function addTtsProgressListener(
  listener: (event: TtsProgressEvent) => void,
): TtsEventSubscription {
  return subscribe(TTS_NATIVE_EVENTS.progress, listener);
}

/** 订阅播放状态变化事件。 */
export function addTtsStateChangedListener(
  listener: (event: TtsStateChangedEvent) => void,
): TtsEventSubscription {
  return subscribe(TTS_NATIVE_EVENTS.stateChanged, listener);
}

/** 订阅章节播放完成事件。 */
export function addTtsChapterCompletedListener(
  listener: (event: TtsChapterCompletedEvent) => void,
): TtsEventSubscription {
  return subscribe(TTS_NATIVE_EVENTS.chapterCompleted, listener);
}

/** 订阅音色下载进度事件。 */
export function addTtsVoiceDownloadProgressListener(
  listener: (event: TtsVoiceDownloadProgressEvent) => void,
): TtsEventSubscription {
  return subscribe(TTS_NATIVE_EVENTS.voiceDownloadProgress, listener);
}

/** 订阅朗读错误事件。 */
export function addTtsErrorListener(
  listener: (event: TtsErrorEvent) => void,
): TtsEventSubscription {
  return subscribe(TTS_NATIVE_EVENTS.error, listener);
}

/** 订阅定时关闭触发事件。 */
export function addTtsSleepTimerFinishedListener(
  listener: (event: TtsSleepTimerFinishedEvent) => void,
): TtsEventSubscription {
  return subscribe(TTS_NATIVE_EVENTS.sleepTimerFinished, listener);
}
