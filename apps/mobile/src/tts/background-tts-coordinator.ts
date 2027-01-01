/**
 * 应用根级后台听书协调器（VAN-427 ~ VAN-431 独立审核返修）。
 *
 * 纯 TypeScript，零 React Native / Expo 运行时依赖（便于 Vitest 直接单测）：
 * - `flushTtsListeningSecondsByBook`：单飞队列，逐书分片入账原生累计的真实听书秒数；
 *   写库失败把该书剩余未入账秒数退回原生书桶（零丢账、零串书）。
 * - `continueTtsToNextChapterInBackground`：阅读器未打开（或正在看别的书）时，
 *   收到章节播完事件后从本地 SQLite 读会话、定位下一章、写入新章进度并以
 *   `isChapterContinuation: true` 续播（命中原生 5 秒章尾宽限期）。
 */
import type { SqliteDriver } from '../db/driver';
import {
  formatDeviceLocalDate,
  type RecordActiveReadingTimeInput,
  type RecordActiveReadingTimeResult,
  type ReaderSession,
} from '../db/reader-store';
import type { TtsPreferences } from '../db/app-meta';
import type {
  TtsChapterCompletedEvent,
  TtsPlaybackPayload,
  TtsPlaybackSnapshot,
  TtsPlaybackState,
  TtsSleepTimerPreset,
  TtsSpeed,
  TtsVoiceId,
} from '../../modules/glint-tts/src';
import {
  resolveChapterSlotIndex,
  resolveReaderProgressAnchors,
} from '../reader/reader-state';
import {
  buildTtsChapterParagraphs,
  chunkListeningSeconds,
  resolveNextChapterSlotForTts,
  resolveTtsSleepTimerMinutes,
  resolveTtsStartPosition,
} from '../reader/tts-reading-session';
import {
  normalizeTtsSleepTimer,
  normalizeTtsSpeed,
  normalizeTtsVoiceId,
} from './tts-voices';

/** 逐书听书时长入账依赖（可注入以便单测）。 */
export interface FlushTtsListeningDeps {
  readonly getDatabase: () => SqliteDriver | null;
  readonly drainListeningSecondsByBook: () => Promise<Record<string, number>>;
  readonly restoreListeningSeconds: (bookId: string, seconds: number) => Promise<boolean>;
  readonly recordActiveReadingTime: (
    driver: SqliteDriver,
    input: RecordActiveReadingTimeInput,
  ) => Promise<RecordActiveReadingTimeResult>;
  readonly onReward?: () => void;
  /** 至少有一片真实入账时回调（用于刷新今日统计，空跑不触发）。 */
  readonly onFlushed?: () => void;
  readonly now?: () => number;
  readonly localDate?: () => string;
}

/** 后台跨章续播依赖（可注入以便单测）。 */
export interface ContinueTtsInBackgroundDeps {
  readonly getDatabase: () => SqliteDriver | null;
  readonly loadReaderSession: (
    driver: SqliteDriver,
    bookId: string,
  ) => Promise<ReaderSession | null>;
  readonly saveReaderProgress: (
    driver: SqliteDriver,
    input: {
      readonly bookId: string;
      readonly chapterIndex: number;
      readonly paragraphIndex: number;
      readonly localScrollOffset: number;
      readonly localDate: string;
      readonly mode?: 'reading' | 'evidence_preview';
      readonly furthestAnchor?: {
        readonly chapterIndex: number;
        readonly paragraphIndex: number;
      };
      readonly localCharOffset?: number;
      readonly localAnchorContentHash?: string | null;
      readonly nowMs?: number;
      readonly resetEpoch?: number;
    },
  ) => Promise<unknown>;
  readonly getTtsPreferences: (driver: SqliteDriver) => Promise<TtsPreferences>;
  readonly getPlaybackSnapshot: () => Promise<TtsPlaybackSnapshot | null>;
  readonly startPlayback: (payload: TtsPlaybackPayload) => Promise<boolean>;
  readonly now?: () => number;
  readonly localDate?: () => string;
}

/** 单飞队列：串行化所有按书排空，避免并发 drain / 写库交错。 */
let flushQueue: Promise<void> = Promise.resolve();

/** 快照语速合法集合（与 TTS_SPEEDS 一致）：非法快照语速回退用户偏好。 */
const VALID_SNAPSHOT_SPEEDS: readonly TtsSpeed[] = [0.8, 1.0, 1.2, 1.5];

/**
 * 写库失败且原生回退也失败时留存待重试的秒数（按书归属，绝不丢账）。
 * 下一次 `flushTtsListeningSecondsByBook` 排空时先取出本桶再与原生排空结果合并入账。
 */
const unrestoredListeningSecondsByBook = new Map<string, number>();

/* ------------------------------------------------------------------ */
/* 应用级手动脱离意图（TtsFollowIntent）                                  */
/* ------------------------------------------------------------------ */

/**
 * 逻辑播放链跟随意图：按书记录“阅读器自动跟随朗读”还是“用户手动脱离（自由阅读）”。
 *
 * `playbackSessionId` 为当前逻辑链绑定的会话号（自动续播无缝继承，`null` 表示链已解除绑定）；
 * `revision` 每次变更加一，便于上层丢弃过期意图。
 */
export interface TtsFollowIntent {
  readonly bookId: string;
  readonly playbackSessionId: number | null;
  readonly detached: boolean;
  readonly revision: number;
}

const ttsFollowIntentByBook = new Map<string, TtsFollowIntent>();
let ttsFollowIntentRevision = 0;

function normalizeFollowSessionId(sessionId?: number | null): number | null {
  return typeof sessionId === 'number' && Number.isFinite(sessionId) && sessionId > 0
    ? Math.floor(sessionId)
    : null;
}

function writeTtsFollowIntent(
  bookId: string,
  detached: boolean,
  playbackSessionId?: number | null,
): TtsFollowIntent {
  const existing = ttsFollowIntentByBook.get(bookId);
  const normalized = normalizeFollowSessionId(playbackSessionId);
  const resolvedSessionId =
    playbackSessionId === null
      ? null
      : normalized !== null
        ? normalized
        : (existing?.playbackSessionId ?? null);
  const next: TtsFollowIntent = {
    bookId,
    playbackSessionId: resolvedSessionId,
    detached,
    revision: (ttsFollowIntentRevision += 1),
  };
  if (typeof bookId === 'string' && bookId.length > 0) {
    ttsFollowIntentByBook.set(bookId, next);
  }
  return next;
}

/** 标记该书逻辑播放链处于“自动跟随”状态（用户打开了阅读界面并希望跟随朗读）。 */
export function markTtsFollowAttached(
  bookId: string,
  playbackSessionId?: number | null,
): TtsFollowIntent {
  return writeTtsFollowIntent(bookId, false, playbackSessionId);
}

/** 标记该书逻辑播放链“手动脱离”：后台继续连播下一章，但绝不覆盖用户手动阅读位置。 */
export function markTtsFollowDetached(
  bookId: string,
  playbackSessionId?: number | null,
): TtsFollowIntent {
  return writeTtsFollowIntent(bookId, true, playbackSessionId);
}

/** 读取该书当前跟随意图；未登记返回 null。 */
export function getTtsFollowIntent(bookId: string): TtsFollowIntent | null {
  if (typeof bookId !== 'string' || bookId.length === 0) {
    return null;
  }
  return ttsFollowIntentByBook.get(bookId) ?? null;
}

/**
 * 该书当前是否处于手动脱离状态。
 *
 * - 意图已登记且 `detached === true` 才返回 true；
 * - 若意图绑定了具体会话号且调用方也给出了会话号，二者不一致视为不同逻辑链，返回 false。
 */
export function isTtsFollowDetachedForBook(
  bookId: string,
  playbackSessionId?: number | null,
): boolean {
  const intent = getTtsFollowIntent(bookId);
  if (intent === null || intent.detached !== true) {
    return false;
  }
  const session = normalizeFollowSessionId(playbackSessionId);
  if (intent.playbackSessionId === null || session === null) {
    return true;
  }
  return intent.playbackSessionId === session;
}

/**
 * 自动续播把脱离状态无缝延续到下一章新会话：不因 `playbackSessionId` 递增而丢失脱离状态。
 * `toSessionId` 缺省 / null 表示逻辑链解除具体会话绑定（后续仍按书延续脱离意图）。
 */
export function inheritTtsFollowIntentSession(
  bookId: string,
  fromSessionId: number,
  toSessionId?: number | null,
): void {
  const intent = ttsFollowIntentByBook.get(bookId);
  if (intent === undefined) {
    return;
  }
  const from = normalizeFollowSessionId(fromSessionId);
  if (from === null) {
    return;
  }
  if (intent.playbackSessionId !== null && intent.playbackSessionId !== from) {
    return;
  }
  ttsFollowIntentByBook.set(bookId, {
    bookId,
    playbackSessionId: normalizeFollowSessionId(toSessionId),
    detached: intent.detached,
    revision: (ttsFollowIntentRevision += 1),
  });
}

/** 清除跟随意图；不传 bookId 时清空全部书目。 */
export function clearTtsFollowIntent(bookId?: string): void {
  if (typeof bookId === 'string') {
    ttsFollowIntentByBook.delete(bookId);
  } else {
    ttsFollowIntentByBook.clear();
  }
  ttsFollowIntentRevision += 1;
}

/* ------------------------------------------------------------------ */
/* 应用根当前活跃书归属协调（MINOR-04）                                  */
/* ------------------------------------------------------------------ */

/** 应用根记载的原生当前活跃书与会话号。 */
export interface BackgroundTtsBookOwnership {
  readonly bookId: string | null;
  readonly sessionId: number | null;
}

/** 归属协调所需的最小状态事件形状。 */
export interface BackgroundTtsOwnershipEvent {
  readonly state: TtsPlaybackState;
  readonly bookId?: string | null;
  readonly playbackSessionId?: number | null;
}

/** 归属协调结果：新状态 + 需要清除跟随意图的旧书号（null 表示无需清理）。 */
export interface BackgroundTtsOwnershipReconcileResult {
  readonly ownership: BackgroundTtsBookOwnership;
  readonly clearBookId: string | null;
}

/**
 * 纯函数：按原生状态事件协调应用根"当前活跃书归属"并给出需要清理跟随意图的书号。
 *
 * - 过期会话号（有效正数且小于当前 sessionId）的状态事件直接忽略，绝不被乱序事件误清当前书意图；
 * - loading / playing / paused：更新会话号；切到另一本书时清理旧书残留意图；
 * - stopped / idle：清理事件书号（无书号时清理当前书记录）对应的跟随意图并解除归属。
 */
export function reconcileBackgroundTtsBookOwnership(
  prev: BackgroundTtsBookOwnership,
  event: BackgroundTtsOwnershipEvent,
): BackgroundTtsOwnershipReconcileResult {
  const rawSessionId = event.playbackSessionId;
  const eventSessionId =
    typeof rawSessionId === 'number' && Number.isFinite(rawSessionId) && rawSessionId > 0
      ? Math.floor(rawSessionId)
      : null;
  if (eventSessionId !== null && prev.sessionId !== null && eventSessionId < prev.sessionId) {
    return { ownership: prev, clearBookId: null };
  }
  const nextSessionId = eventSessionId !== null ? eventSessionId : prev.sessionId;
  const eventBookId =
    typeof event.bookId === 'string' && event.bookId.length > 0 ? event.bookId : null;

  if (event.state === 'loading' || event.state === 'playing' || event.state === 'paused') {
    if (eventBookId !== null && eventBookId !== prev.bookId) {
      return {
        ownership: { bookId: eventBookId, sessionId: nextSessionId },
        clearBookId: prev.bookId,
      };
    }
    return {
      ownership: { bookId: prev.bookId, sessionId: nextSessionId },
      clearBookId: null,
    };
  }
  if (event.state === 'stopped' || event.state === 'idle') {
    if (eventBookId !== null) {
      return {
        ownership: {
          bookId: eventBookId === prev.bookId ? null : prev.bookId,
          sessionId: nextSessionId,
        },
        clearBookId: eventBookId,
      };
    }
    if (prev.bookId !== null) {
      return {
        ownership: { bookId: null, sessionId: nextSessionId },
        clearBookId: prev.bookId,
      };
    }
    return {
      ownership: { bookId: null, sessionId: nextSessionId },
      clearBookId: null,
    };
  }
  return { ownership: prev, clearBookId: null };
}

/* ------------------------------------------------------------------ */
/* 退出交接协调状态（解决 requestExit 与章尾续播竞态）                    */
/* ------------------------------------------------------------------ */

interface ReaderExitState {
  readonly promise: Promise<void> | null;
}

const readerExitByBook = new Map<string, ReaderExitState>();

/**
 * 登记阅读器正在退出：`exitSavePromise` 为退出时需要落盘的旧章保存流程。
 * 后台续播在写新章进度前会等待该 Promise 完成，避免旧章保存晚到倒写覆盖新章。
 */
export function markReaderExitingForTts(
  bookId: string,
  exitSavePromise?: Promise<void> | null,
): void {
  if (typeof bookId !== 'string' || bookId.length === 0) {
    return;
  }
  const existing = readerExitByBook.get(bookId);
  let pending: Promise<void> | null = existing?.promise ?? null;
  if (exitSavePromise !== undefined && exitSavePromise !== null) {
    pending = Promise.resolve(exitSavePromise).then(
      () => undefined,
      () => undefined,
    );
  }
  readerExitByBook.set(bookId, { promise: pending });
}

/** 清除阅读器退出标记；不传 bookId 时清空全部书目。 */
export function clearReaderExitingForTts(bookId?: string): void {
  if (typeof bookId === 'string') {
    readerExitByBook.delete(bookId);
  } else {
    readerExitByBook.clear();
  }
}

/** 该书阅读器是否正处于退出交接中。 */
export function isReaderExitingForTts(bookId: string): boolean {
  if (typeof bookId !== 'string' || bookId.length === 0) {
    return false;
  }
  return readerExitByBook.has(bookId);
}

/** 安全等待已登记的退出保存 Promise：吞掉异常，绝不阻断续播落库。 */
export async function awaitReaderExitSaveForTts(bookId: string): Promise<void> {
  const entry = readerExitByBook.get(bookId);
  if (entry === undefined || entry.promise === null) {
    return;
  }
  try {
    await entry.promise;
  } catch {
    // 退出保存失败不阻断后台续播落库。
  }
}

/** 单测隔离用：清空内存待重试桶与跟随 / 退出协调状态（不影响单飞队列）。 */
export function resetBackgroundTtsCoordinatorForTests(): void {
  unrestoredListeningSecondsByBook.clear();
  ttsFollowIntentByBook.clear();
  readerExitByBook.clear();
  ttsFollowIntentRevision = 0;
}

function putBackUnrestoredSeconds(byBook: Iterable<readonly [string, number]>): void {
  for (const [bookId, seconds] of byBook) {
    if (bookId.length === 0 || !Number.isFinite(seconds) || seconds <= 0) {
      continue;
    }
    unrestoredListeningSecondsByBook.set(
      bookId,
      (unrestoredListeningSecondsByBook.get(bookId) ?? 0) + seconds,
    );
  }
}

async function runFlushTtsListeningSecondsByBook(deps: FlushTtsListeningDeps): Promise<void> {
  const driver = deps.getDatabase();
  if (driver === null) {
    // 数据库尚未就绪：不排空原生桶、不动内存重试桶，留待下次重试，绝不丢秒。
    return;
  }
  // 先取出内存待重试桶，再排空原生，合并同书秒数（单飞队列保证不会与自身并发）。
  const pendingBeforeDrain = new Map<string, number>(unrestoredListeningSecondsByBook);
  unrestoredListeningSecondsByBook.clear();
  let drained: Record<string, number>;
  try {
    drained = await deps.drainListeningSecondsByBook();
  } catch {
    // 原生排空异常：把已取出的内存重试桶原样放回，绝不丢账。
    putBackUnrestoredSeconds(pendingBeforeDrain.entries());
    return;
  }
  const merged: Record<string, number> = {};
  const addSeconds = (bookId: string, seconds: number): void => {
    if (bookId.length === 0 || !Number.isFinite(seconds) || seconds <= 0) {
      return;
    }
    merged[bookId] = (merged[bookId] ?? 0) + seconds;
  };
  if (drained !== null && typeof drained === 'object') {
    for (const [bookId, seconds] of Object.entries(drained)) {
      if (typeof seconds === 'number') {
        addSeconds(bookId, seconds);
      }
    }
  }
  for (const [bookId, seconds] of pendingBeforeDrain) {
    addSeconds(bookId, seconds);
  }
  const entries = Object.entries(merged);
  if (entries.length === 0) {
    return;
  }
  const clock = deps.now ?? Date.now;
  const dateOf = deps.localDate ?? (() => formatDeviceLocalDate());
  let flushedAny = false;
  for (const [bookId, rawSeconds] of entries) {
    if (typeof bookId !== 'string' || bookId.length === 0) {
      continue;
    }
    if (typeof rawSeconds !== 'number' || !Number.isFinite(rawSeconds) || rawSeconds <= 0) {
      continue;
    }
    const chunks = chunkListeningSeconds(rawSeconds, 60);
    if (chunks.length === 0) {
      continue;
    }
    let remaining = chunks.reduce((sum, value) => sum + value, 0);
    const localDate = dateOf();
    for (const chunk of chunks) {
      try {
        const result = await deps.recordActiveReadingTime(driver, {
          bookId,
          localDate,
          deltaSeconds: chunk,
          nowMs: clock(),
        });
        remaining -= chunk;
        flushedAny = true;
        if (result.newlyRewarded) {
          deps.onReward?.();
        }
      } catch {
        // 写库失败：把本书剩余未入账秒数退回原生书桶；原生回退失败则留存内存重试桶，绝不静默丢账。
        if (remaining > 0) {
          let restored = false;
          try {
            restored = (await deps.restoreListeningSeconds(bookId, remaining)) === true;
          } catch {
            restored = false;
          }
          if (restored !== true) {
            putBackUnrestoredSeconds([[bookId, remaining]]);
          }
        }
        break;
      }
    }
  }
  if (flushedAny) {
    deps.onFlushed?.();
  }
}

/**
 * 逐书排空原生累计听书秒数并分片写入 `recordActiveReadingTime`。
 *
 * 单飞队列保证多入口（阅读器 / 应用根 Hook / 切后台）同时调用时不会并发 drain 或乱序写库。
 */
export function flushTtsListeningSecondsByBook(deps: FlushTtsListeningDeps): Promise<void> {
  const task = flushQueue.then(() => runFlushTtsListeningSecondsByBook(deps));
  flushQueue = task.catch(() => undefined);
  return task;
}

/**
 * 阅读器未持有当前章朗读时的后台跨章续播。
 *
 * - 定时关闭「播完本章」(`stoppedBySleepTimer === true`) 或末章：不续播，返回 false；
 * - 否则读库定位下一章，写入新章起点进度，并以 `isChapterContinuation: true` 无缝续播。
 */
export async function continueTtsToNextChapterInBackground(
  event: TtsChapterCompletedEvent,
  deps: ContinueTtsInBackgroundDeps,
): Promise<boolean> {
  if (event.stoppedBySleepTimer === true) {
    return false;
  }
  // 必须携带合法来源会话号：缺少会话号的章尾事件无法做原子认领，直接拒绝续播。
  if (
    typeof event.playbackSessionId !== 'number' ||
    !Number.isFinite(event.playbackSessionId) ||
    event.playbackSessionId <= 0
  ) {
    return false;
  }
  const driver = deps.getDatabase();
  if (driver === null) {
    return false;
  }
  let session: ReaderSession | null;
  try {
    session = await deps.loadReaderSession(driver, event.bookId);
  } catch {
    return false;
  }
  if (session === null || session.chapters.length === 0) {
    return false;
  }
  const chapters = session.chapters;
  const completedSlot = resolveChapterSlotIndex(chapters, event.chapterIndex);
  // 强制精确校验章号：书目变更 / 稀疏章号不匹配时绝不跳错章。
  if (chapters[completedSlot]?.chapterIndex !== event.chapterIndex) {
    return false;
  }
  const nextSlot = resolveNextChapterSlotForTts(
    completedSlot,
    chapters.length,
    event.stoppedBySleepTimer,
  );
  if (nextSlot === null) {
    return false;
  }
  const nextChapter = chapters[nextSlot];
  if (nextChapter === undefined) {
    return false;
  }
  const paragraphs = buildTtsChapterParagraphs(nextChapter.title, nextChapter.paragraphs);
  if (paragraphs.length === 0) {
    return false;
  }
  const start = resolveTtsStartPosition({
    paragraphs,
    currentParagraphIndex: 0,
    currentLocalCharOffset: 0,
  });
  if (start === null) {
    return false;
  }

  // 优先沿用当前活跃快照的合法 voiceId / speed；缺失或非法时回退本地偏好。
  let prefs: TtsPreferences | null = null;
  try {
    prefs = await deps.getTtsPreferences(driver);
  } catch {
    prefs = null;
  }
  let snapshot: TtsPlaybackSnapshot | null = null;
  try {
    snapshot = await deps.getPlaybackSnapshot();
  } catch {
    snapshot = null;
  }
  // 前置验证快照未被其他会话取代：已停播 / 已切去 B 书 / 定时到期转 stopped / 会话号变化一律拒绝续播。
  if (snapshot !== null) {
    if (
      snapshot.bookId !== event.bookId ||
      snapshot.state !== 'loading' ||
      snapshot.chapterIndex !== event.chapterIndex
    ) {
      return false;
    }
    if (
      typeof snapshot.playbackSessionId === 'number' &&
      snapshot.playbackSessionId !== event.playbackSessionId
    ) {
      return false;
    }
  }
  // 快照字段合法性校验：非法值绝不直接透传，回退用户偏好再归一化。
  let snapshotVoiceId: TtsVoiceId | undefined;
  let snapshotSpeed: TtsSpeed | undefined;
  const snapshotMatchesBook = snapshot !== null && snapshot.bookId === event.bookId;
  if (snapshot !== null && snapshotMatchesBook) {
    if (
      typeof snapshot.voiceId === 'string' &&
      normalizeTtsVoiceId(snapshot.voiceId) === snapshot.voiceId
    ) {
      snapshotVoiceId = snapshot.voiceId;
    }
    if (
      typeof snapshot.speed === 'number' &&
      VALID_SNAPSHOT_SPEEDS.includes(snapshot.speed)
    ) {
      snapshotSpeed = snapshot.speed;
    }
  }
  const voiceId: TtsVoiceId = normalizeTtsVoiceId(snapshotVoiceId ?? prefs?.voiceId);
  const speed: TtsSpeed = normalizeTtsSpeed(snapshotSpeed ?? prefs?.speed);
  // 睡眠定时是纯会话态：只认当前匹配快照中合法的定时模式，绝不从历史偏好 `prefs.sleepTimer`
  // 复活已被用户关闭或已在上一章到期的旧定时。
  const sleepTimerMode: TtsSleepTimerPreset =
    snapshot !== null && snapshotMatchesBook
      ? normalizeTtsSleepTimer(snapshot.sleepTimerMode)
      : 'off';

  const clock = deps.now ?? Date.now;
  const dateOf = deps.localDate ?? (() => formatDeviceLocalDate());
  const nowMs = clock();

  // 通过双进度锚点准备新章起点进度（mode: reading）；仅当原生确认续播成功后才落库，绝不提前污染进度。
  const anchors = resolveReaderProgressAnchors({
    chapters: chapters.map((chapter) => ({
      chapterIndex: chapter.chapterIndex,
      paragraphCount: chapter.paragraphCount,
    })),
    chapterSlot: nextSlot,
    resumeParagraphIndex: start.startParagraphIndex,
    reachedBookEnd: false,
  });

  const payload: TtsPlaybackPayload = {
    bookId: event.bookId,
    bookTitle: session.title,
    chapterIndex: nextChapter.chapterIndex,
    chapterSlot: nextSlot,
    chapterTitle: nextChapter.title,
    paragraphs,
    startParagraphIndex: start.startParagraphIndex,
    startUtf16Offset: start.startUtf16Offset,
    voiceId,
    speed,
    sleepTimerMode,
    sleepTimerMinutes: resolveTtsSleepTimerMinutes(sleepTimerMode),
    isChapterContinuation: true,
    expectedPlaybackSessionId: event.playbackSessionId,
    expectedSourceChapterIndex: event.chapterIndex,
  };
  let started = false;
  try {
    started = (await deps.startPlayback(payload)) === true;
  } catch {
    return false;
  }
  if (!started) {
    // 原生拒绝续播（定时到期 / 重复章尾事件 / 并发认领失败）：不写新章进度，避免污染阅读进度。
    return false;
  }
  const detached = isTtsFollowDetachedForBook(event.bookId, event.playbackSessionId);
  if (detached) {
    // 用户手动脱离跟随：后台继续连播下一章，但绝不写阅读进度覆盖用户手动阅读位置；
    // 脱离意图延续到新会话（解除具体会话号绑定，按书继续保持脱离）。
    inheritTtsFollowIntentSession(event.bookId, event.playbackSessionId, null);
    return true;
  }
  // 未脱离跟随：先等待阅读器退出时的旧章保存落盘完毕，绝不让旧章保存晚到倒写覆盖新章进度。
  await awaitReaderExitSaveForTts(event.bookId);
  try {
    await deps.saveReaderProgress(driver, {
      bookId: event.bookId,
      chapterIndex: anchors.resumeAnchor.chapterIndex,
      paragraphIndex: anchors.resumeAnchor.paragraphIndex,
      localScrollOffset: 0,
      localDate: dateOf(),
      mode: 'reading',
      furthestAnchor: anchors.furthestAnchor,
      localCharOffset: start.startUtf16Offset,
      localAnchorContentHash: nextChapter.contentHash,
      nowMs,
      // 显式透传重读轮次：后台续播在途期间用户“从头重读”时旧轮次保存会被拒绝，绝不覆盖新轮次进度。
      resetEpoch: session.progress.resetEpoch,
    });
  } catch {
    // 进度写入失败不阻断续播，原生仍会在播报时持久化快照。
  }
  return true;
}
