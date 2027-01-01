/**
 * 应用根级后台听书协调器真实行为测试（批次 18C 返修）。
 *
 * 走真实 `node:sqlite` 迁移库，不 mock 任何 SQL：
 * - A/B 两书按书归属分片入账（不串书、不丢秒）+ 180 秒奖励触发；
 * - 写库失败把该书剩余未入账秒数退回原生书桶（零丢账）；
 * - 退出阅读器后收到 `onChapterCompleted` 自动读库并启动下一章（含 `isChapterContinuation: true`）；
 * - 定时结束（`stoppedBySleepTimer`）或末章绝不续播。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { computeChapterHash } from '@glint/core';

import type { SqliteDriver } from '../../db/driver';
import { runLocalMigrations } from '../../db/migrations';
import {
  getTtsPreferences,
  setTtsPreferences,
} from '../../db/app-meta';
import {
  loadReaderSession,
  recordActiveReadingTime,
  saveReaderProgress,
} from '../../db/reader-store';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import {
  clearReaderExitingForTts,
  clearTtsFollowIntent,
  continueTtsToNextChapterInBackground,
  flushTtsListeningSecondsByBook,
  getTtsFollowIntent,
  isReaderExitingForTts,
  isTtsFollowDetachedForBook,
  markReaderExitingForTts,
  markTtsFollowAttached,
  markTtsFollowDetached,
  reconcileBackgroundTtsBookOwnership,
  resetBackgroundTtsCoordinatorForTests,
  type BackgroundTtsBookOwnership,
  type ContinueTtsInBackgroundDeps,
  type FlushTtsListeningDeps,
} from '../background-tts-coordinator';
import type { TtsPlaybackPayload, TtsPlaybackSnapshot } from '../../../modules/glint-tts/src';

const BOOK_ID = 'coordinator-book';
const LOCAL_DATE = '2026-12-31';

beforeEach(() => {
  resetBackgroundTtsCoordinatorForTests();
});

/** 构造“本书第 0 章、loading、会话 3”的合法续播来源快照。 */
function loadingSnapshot(
  overrides: Partial<TtsPlaybackSnapshot> = {},
): TtsPlaybackSnapshot {
  return {
    state: 'loading',
    bookId: BOOK_ID,
    chapterIndex: 0,
    chapterSlot: 0,
    paragraphIndex: 1,
    sentenceIndex: 0,
    sentenceUtf16Start: 0,
    sentenceUtf16End: 3,
    positionMs: 1000,
    voiceId: 'suqing',
    speed: 1.0,
    sleepTimerMode: 'off',
    sleepTimerMinutes: 0,
    playbackSessionId: 3,
    ...overrides,
  };
}

const CHAPTER_TEXTS: readonly (readonly string[])[] = [
  ['第一章第一段。', '第一章第二段。'],
  ['第二章第一段。', '第二章第二段。'],
  ['第三章第一段。', '第三章第二段。'],
];

/** 建一本指定章数（每章 2 段）的书，返回真实迁移后的内存库。 */
async function openChapterBook(chapterCount: number): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, NULL, NULL, 'book_pack', 'literary', '协调器测试书', '测试作者', NULL, NULL,
       'leaf', 'stacked_bars', ?, 0, 0, 0, 100, 100)`,
    [BOOK_ID, chapterCount],
  );
  for (let index = 0; index < chapterCount; index += 1) {
    const paragraphs = CHAPTER_TEXTS[index] ?? [];
    await driver.run(
      `INSERT INTO chapters (
         book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count,
         content_hash, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        BOOK_ID,
        `ch-${index}`,
        index,
        `第 ${index + 1} 章`,
        JSON.stringify(paragraphs),
        paragraphs.length,
        paragraphs.join('').length,
        computeChapterHash(`第 ${index + 1} 章`, paragraphs),
      ],
    );
  }
  await driver.run('INSERT INTO reading_progress (book_id, updated_at_ms) VALUES (?, 100)', [
    BOOK_ID,
  ]);
  return driver;
}

async function openTwoChapterBook(): Promise<SqliteDriver> {
  return openChapterBook(2);
}

describe('flushTtsListeningSecondsByBook', () => {
  it('P2-9：显式 null 解绑原会话号，省略参数仍保留原绑定', () => {
    markTtsFollowDetached('book-unbind', 7);
    expect(getTtsFollowIntent('book-unbind')?.playbackSessionId).toBe(7);
    // 省略 playbackSessionId：保留原会话号绑定。
    markTtsFollowAttached('book-unbind');
    expect(getTtsFollowIntent('book-unbind')).toMatchObject({
      detached: false,
      playbackSessionId: 7,
    });
    // 显式 null：解绑原会话号。
    markTtsFollowDetached('book-unbind', null);
    expect(getTtsFollowIntent('book-unbind')).toMatchObject({
      detached: true,
      playbackSessionId: null,
    });
    // 解绑后省略参数仍保持 null。
    markTtsFollowAttached('book-unbind');
    expect(getTtsFollowIntent('book-unbind')?.playbackSessionId).toBeNull();
    // markTtsFollowAttached 显式 null 同样解绑已有会话号。
    markTtsFollowDetached('book-unbind', 11);
    expect(getTtsFollowIntent('book-unbind')?.playbackSessionId).toBe(11);
    markTtsFollowAttached('book-unbind', null);
    expect(getTtsFollowIntent('book-unbind')).toMatchObject({
      detached: false,
      playbackSessionId: null,
    });
  });

  it('A/B 两书按书归属分片入账，绝不串书，并触发当日阅读奖励', async () => {
    const driver = await openTwoChapterBook();
    const calls: { readonly bookId: string; readonly deltaSeconds: number }[] = [];
    let rewardCount = 0;
    const deps: FlushTtsListeningDeps = {
      getDatabase: () => driver,
      drainListeningSecondsByBook: async () => ({ 'book-a': 125, 'book-b': 65 }),
      restoreListeningSeconds: async () => true,
      recordActiveReadingTime: async (db, input) => {
        calls.push({ bookId: input.bookId, deltaSeconds: input.deltaSeconds });
        return recordActiveReadingTime(db, input);
      },
      onReward: () => {
        rewardCount += 1;
      },
      now: () => 1_800_000_000_000,
      localDate: () => LOCAL_DATE,
    };

    await flushTtsListeningSecondsByBook(deps);

    expect(calls).toEqual([
      { bookId: 'book-a', deltaSeconds: 60 },
      { bookId: 'book-a', deltaSeconds: 60 },
      { bookId: 'book-a', deltaSeconds: 5 },
      { bookId: 'book-b', deltaSeconds: 60 },
      { bookId: 'book-b', deltaSeconds: 5 },
    ]);
    expect(rewardCount).toBe(1);
    const row = await driver.getFirst<{ active_seconds: number }>(
      'SELECT active_seconds FROM daily_reading_logs WHERE local_date = ?',
      [LOCAL_DATE],
    );
    expect(row?.active_seconds).toBe(190);
  });

  it('写库失败时把该书剩余未入账秒数退回原生桶，零丢账', async () => {
    const driver = await openTwoChapterBook();
    // 模拟原生按书分桶：drain 后桶清空，restore 回补剩余秒数。
    const nativeBuckets: Record<string, number> = { 'book-a': 130, 'book-b': 60 };
    let callsForBookA = 0;
    const recorded: { readonly bookId: string; readonly deltaSeconds: number }[] = [];
    const deps: FlushTtsListeningDeps = {
      getDatabase: () => driver,
      drainListeningSecondsByBook: async () => {
        const snapshot = { ...nativeBuckets };
        for (const key of Object.keys(nativeBuckets)) {
          delete nativeBuckets[key];
        }
        return snapshot;
      },
      restoreListeningSeconds: async (bookId, seconds) => {
        nativeBuckets[bookId] = (nativeBuckets[bookId] ?? 0) + seconds;
        return true;
      },
      recordActiveReadingTime: async (db, input) => {
        recorded.push({ bookId: input.bookId, deltaSeconds: input.deltaSeconds });
        if (input.bookId === 'book-a') {
          callsForBookA += 1;
          if (callsForBookA === 2) {
            throw new Error('database is locked');
          }
        }
        return recordActiveReadingTime(db, input);
      },
      now: () => 1_800_000_000_000,
      localDate: () => LOCAL_DATE,
    };

    await flushTtsListeningSecondsByBook(deps);

    // book-a 第一片 60 秒成功，第二片失败 → 剩余 70 秒（60 失败片 + 10 尾数）退回原生桶。
    expect(nativeBuckets['book-a']).toBe(70);
    expect(nativeBuckets['book-b']).toBeUndefined();
    expect(recorded).toEqual([
      { bookId: 'book-a', deltaSeconds: 60 },
      { bookId: 'book-a', deltaSeconds: 60 },
      { bookId: 'book-b', deltaSeconds: 60 },
    ]);
    const row = await driver.getFirst<{ active_seconds: number }>(
      'SELECT active_seconds FROM daily_reading_logs WHERE local_date = ?',
      [LOCAL_DATE],
    );
    expect(row?.active_seconds).toBe(120);
  });

  it('数据库未就绪时不排空原生桶，留待下次重试', async () => {
    let drainCalled = false;
    const deps: FlushTtsListeningDeps = {
      getDatabase: () => null,
      drainListeningSecondsByBook: async () => {
        drainCalled = true;
        return { 'book-a': 60 };
      },
      restoreListeningSeconds: async () => true,
      recordActiveReadingTime: async () => {
        throw new Error('should not be called');
      },
    };
    await flushTtsListeningSecondsByBook(deps);
    expect(drainCalled).toBe(false);
  });

  it('写库失败且原生回退也失败时留存内存重试桶，下次排空自动合并补入账', async () => {
    const driver = await openTwoChapterBook();
    const recorded: { readonly bookId: string; readonly deltaSeconds: number }[] = [];
    let failSqlite = true;
    let pass = 0;
    const deps: FlushTtsListeningDeps = {
      getDatabase: () => driver,
      drainListeningSecondsByBook: async (): Promise<Record<string, number>> => {
        pass += 1;
        return pass === 1 ? { 'book-a': 130 } : {};
      },
      restoreListeningSeconds: async () => false,
      recordActiveReadingTime: async (db, input) => {
        recorded.push({ bookId: input.bookId, deltaSeconds: input.deltaSeconds });
        if (failSqlite) {
          throw new Error('database is locked');
        }
        return recordActiveReadingTime(db, input);
      },
      now: () => 1_800_000_000_000,
      localDate: () => LOCAL_DATE,
    };

    // 第一次：SQLite 写失败且原生回退失败 → 130 秒全部留存内存重试桶。
    await flushTtsListeningSecondsByBook(deps);
    expect(pass).toBe(1);

    // 第二次：原生排空为空，仍会合并内存重试桶并补入账。
    failSqlite = false;
    recorded.length = 0;
    await flushTtsListeningSecondsByBook(deps);
    expect(pass).toBe(2);
    expect(recorded).toEqual([
      { bookId: 'book-a', deltaSeconds: 60 },
      { bookId: 'book-a', deltaSeconds: 60 },
      { bookId: 'book-a', deltaSeconds: 10 },
    ]);
    const row = await driver.getFirst<{ active_seconds: number }>(
      'SELECT active_seconds FROM daily_reading_logs WHERE local_date = ?',
      [LOCAL_DATE],
    );
    expect(row?.active_seconds).toBe(130);

    // 重试桶已被消费：第三次排空不会再重复入账。
    recorded.length = 0;
    await flushTtsListeningSecondsByBook(deps);
    expect(recorded).toEqual([]);
  });
});

describe('continueTtsToNextChapterInBackground', () => {
  function buildContinueDeps(
    driver: SqliteDriver,
    overrides: Partial<ContinueTtsInBackgroundDeps>,
  ): {
    readonly deps: ContinueTtsInBackgroundDeps;
    readonly payloads: TtsPlaybackPayload[];
  } {
    const payloads: TtsPlaybackPayload[] = [];
    const deps: ContinueTtsInBackgroundDeps = {
      getDatabase: () => driver,
      loadReaderSession,
      saveReaderProgress,
      getTtsPreferences,
      getPlaybackSnapshot: async () => null,
      startPlayback: async (payload) => {
        payloads.push(payload);
        return true;
      },
      now: () => 1_800_000_000_000,
      localDate: () => LOCAL_DATE,
      ...overrides,
    };
    return { deps, payloads };
  }

  it('退出阅读器后收到章节完成：自动读库定位下一章并以 isChapterContinuation 续播', async () => {
    const driver = await openTwoChapterBook();
    await setTtsPreferences(driver, { voiceId: 'suqing', speed: 1.0, sleepTimer: 'off' });
    const snapshot: TtsPlaybackSnapshot = {
      state: 'loading',
      bookId: BOOK_ID,
      chapterIndex: 0,
      chapterSlot: 0,
      paragraphIndex: 1,
      sentenceIndex: 0,
      sentenceUtf16Start: 0,
      sentenceUtf16End: 3,
      positionMs: 1000,
      voiceId: 'linxi',
      speed: 1.2,
      sleepTimerMode: '15m',
      sleepTimerMinutes: 15,
      playbackSessionId: 3,
    };
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => snapshot,
    });

    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );

    expect(started).toBe(true);
    expect(payloads).toHaveLength(1);
    const payload = payloads[0]!;
    expect(payload.bookId).toBe(BOOK_ID);
    expect(payload.chapterIndex).toBe(1);
    expect(payload.chapterSlot).toBe(1);
    expect(payload.chapterTitle).toBe('第 2 章');
    expect(payload.isChapterContinuation).toBe(true);
    expect(payload.expectedPlaybackSessionId).toBe(3);
    expect(payload.expectedSourceChapterIndex).toBe(0);
    expect(payload.voiceId).toBe('linxi');
    expect(payload.speed).toBe(1.2);
    expect(payload.sleepTimerMode).toBe('15m');
    expect(payload.sleepTimerMinutes).toBe(15);
    expect(payload.startParagraphIndex).toBe(0);
    expect(payload.startUtf16Offset).toBe(0);
    expect(payload.paragraphs.map((item) => item.text)).toEqual([
      '第二章第一段。',
      '第二章第二段。',
    ]);

    // 新章进度已写入本地 SQLite。
    const progress = await driver.getFirst<{
      resume_chapter_index: number;
      resume_paragraph_index: number;
    }>(
      `SELECT resume_chapter_index, resume_paragraph_index
         FROM reading_progress WHERE book_id = ?`,
      [BOOK_ID],
    );
    expect(progress?.resume_chapter_index).toBe(1);
    expect(progress?.resume_paragraph_index).toBe(0);
  });

  it('定时结束（stoppedBySleepTimer）绝不续播', async () => {
    const driver = await openTwoChapterBook();
    const { deps, payloads } = buildContinueDeps(driver, {});
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: true,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toEqual([]);
  });

  it('末章完成绝不续播，不写入新章进度', async () => {
    const driver = await openTwoChapterBook();
    const { deps, payloads } = buildContinueDeps(driver, {});
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 1,
        chapterSlot: 1,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toEqual([]);
  });

  it('快照缺失时回退本地音色 / 语速 / 定时偏好', async () => {
    const driver = await openTwoChapterBook();
    await setTtsPreferences(driver, { voiceId: 'luchuan', speed: 0.8, sleepTimer: 'off' });
    const { deps, payloads } = buildContinueDeps(driver, {});
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(true);
    const payload = payloads[0]!;
    expect(payload.voiceId).toBe('luchuan');
    expect(payload.speed).toBe(0.8);
    expect(payload.sleepTimerMode).toBe('off');
    expect(payload.sleepTimerMinutes).toBe(0);
    expect(payload.isChapterContinuation).toBe(true);
    expect(payload.expectedPlaybackSessionId).toBe(3);
    expect(payload.expectedSourceChapterIndex).toBe(0);
  });

  it('缺少合法来源会话号时不续播', async () => {
    const driver = await openTwoChapterBook();
    const { deps, payloads } = buildContinueDeps(driver, {});
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toEqual([]);
  });

  it('A 书等待续播期间用户切到 B 书（快照换书 / 换会话）：拒绝续播且不写 A 书进度', async () => {
    const driver = await openTwoChapterBook();
    let saveCalls = 0;
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => loadingSnapshot({ bookId: 'book-b', playbackSessionId: 4 }),
      saveReaderProgress: async (db, input) => {
        saveCalls += 1;
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toEqual([]);
    expect(saveCalls).toBe(0);
  });

  it('等待续播期间会话号变化（同书新会话）：拒绝续播且不写进度', async () => {
    const driver = await openTwoChapterBook();
    let saveCalls = 0;
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => loadingSnapshot({ playbackSessionId: 5 }),
      saveReaderProgress: async (db, input) => {
        saveCalls += 1;
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toEqual([]);
    expect(saveCalls).toBe(0);
  });

  it('等待续播期间用户主动停播（快照 stopped）：拒绝续播、不写进度', async () => {
    const driver = await openTwoChapterBook();
    let saveCalls = 0;
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => loadingSnapshot({ state: 'stopped' }),
      saveReaderProgress: async (db, input) => {
        saveCalls += 1;
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toEqual([]);
    expect(saveCalls).toBe(0);
  });

  it('宽限期内分钟定时到期后快照为 stopped + sleepTimerMode off：拒绝续播', async () => {
    const driver = await openTwoChapterBook();
    let saveCalls = 0;
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () =>
        loadingSnapshot({ state: 'stopped', sleepTimerMode: 'off', sleepTimerMinutes: 0 }),
      saveReaderProgress: async (db, input) => {
        saveCalls += 1;
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toEqual([]);
    expect(saveCalls).toBe(0);
  });

  it('原生 startPlayback 拒绝续播（重复章尾事件 / 并发认领失败）：不写新章进度', async () => {
    const driver = await openTwoChapterBook();
    let saveCalls = 0;
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => loadingSnapshot(),
      startPlayback: async (payload) => {
        payloads.push(payload);
        return false;
      },
      saveReaderProgress: async (db, input) => {
        saveCalls += 1;
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.expectedPlaybackSessionId).toBe(3);
    expect(payloads[0]?.expectedSourceChapterIndex).toBe(0);
    expect(saveCalls).toBe(0);
  });

  it('稀疏章号不存在（事件章号与书籍章节不精确匹配）：拒绝续播、不跳错章', async () => {
    const driver = await openTwoChapterBook();
    let saveCalls = 0;
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => loadingSnapshot(),
      saveReaderProgress: async (db, input) => {
        saveCalls += 1;
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 5,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(false);
    expect(payloads).toEqual([]);
    expect(saveCalls).toBe(0);
  });

  it('R03：手动脱离后后台续播照常连播，但绝不覆盖用户手动阅读进度，且脱离意图延续', async () => {
    const driver = await openChapterBook(3);
    await setTtsPreferences(driver, { voiceId: 'suqing', speed: 1.0, sleepTimer: 'off' });
    // 用户已手动读到第 3 章（chapterIndex 2）第 2 段：后台续播目标为第 2 章，绝不可覆盖它。
    await saveReaderProgress(driver, {
      bookId: BOOK_ID,
      chapterIndex: 2,
      paragraphIndex: 1,
      localScrollOffset: 0,
      localDate: LOCAL_DATE,
      mode: 'reading',
      nowMs: 1_800_000_000_000,
    });
    markTtsFollowDetached(BOOK_ID, 3);
    expect(isTtsFollowDetachedForBook(BOOK_ID, 3)).toBe(true);
    let saveCalls = 0;
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => loadingSnapshot(),
      saveReaderProgress: async (db, input) => {
        saveCalls += 1;
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(true);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.chapterIndex).toBe(1);
    expect(payloads[0]?.isChapterContinuation).toBe(true);
    // 手动脱离：不写阅读进度，SQLite 仍保持用户手动位置（第 3 章第 2 段）。
    expect(saveCalls).toBe(0);
    const progress = await driver.getFirst<{
      resume_chapter_index: number;
      resume_paragraph_index: number;
    }>(
      `SELECT resume_chapter_index, resume_paragraph_index
         FROM reading_progress WHERE book_id = ?`,
      [BOOK_ID],
    );
    expect(progress?.resume_chapter_index).toBe(2);
    expect(progress?.resume_paragraph_index).toBe(1);
    // 脱离意图延续到新会话（不因会话号递增丢失）。
    expect(isTtsFollowDetachedForBook(BOOK_ID)).toBe(true);
    expect(getTtsFollowIntent(BOOK_ID)?.detached).toBe(true);
    // 重新标记自动跟随可覆盖脱离意图。
    markTtsFollowAttached(BOOK_ID, 4);
    expect(isTtsFollowDetachedForBook(BOOK_ID, 4)).toBe(false);
    clearTtsFollowIntent(BOOK_ID);
    expect(getTtsFollowIntent(BOOK_ID)).toBeNull();
  });

  it('R08/R09：退出排空慢保存与章尾续播串行，续播先启动、旧章保存先落盘、最终停在第 2 章', async () => {
    const driver = await openChapterBook(2);
    await setTtsPreferences(driver, { voiceId: 'suqing', speed: 1.0, sleepTimer: 'off' });
    const order: string[] = [];
    const slowExitSave = (async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 1,
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        mode: 'reading',
        nowMs: 1_800_000_000_000,
      });
      order.push('exit-save');
    })();
    markReaderExitingForTts(BOOK_ID, slowExitSave);
    expect(isReaderExitingForTts(BOOK_ID)).toBe(true);
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => loadingSnapshot(),
      startPlayback: async (payload) => {
        payloads.push(payload);
        order.push('start-next');
        return true;
      },
      saveReaderProgress: async (db, input) => {
        order.push('save-next');
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(true);
    expect(payloads).toHaveLength(1);
    expect(order).toEqual(['start-next', 'exit-save', 'save-next']);
    const progress = await driver.getFirst<{
      resume_chapter_index: number;
      resume_paragraph_index: number;
    }>(
      `SELECT resume_chapter_index, resume_paragraph_index
         FROM reading_progress WHERE book_id = ?`,
      [BOOK_ID],
    );
    expect(progress?.resume_chapter_index).toBe(1);
    clearReaderExitingForTts(BOOK_ID);
    expect(isReaderExitingForTts(BOOK_ID)).toBe(false);
  });

  it('R10：后台续播显式透传 resetEpoch，重读轮次开始后旧轮次后台保存被拒绝', async () => {
    const driver = await openChapterBook(2);
    await setTtsPreferences(driver, { voiceId: 'suqing', speed: 1.0, sleepTimer: 'off' });
    let capturedResetEpoch: number | undefined;
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => loadingSnapshot(),
      startPlayback: async (payload) => {
        payloads.push(payload);
        // 续播在途期间用户“从头重读”：重读轮次递增并回到第 1 章开头。
        await driver.run(
          `UPDATE reading_progress
              SET reset_epoch = 1,
                  furthest_reset_epoch = 1,
                  furthest_chapter_index = 0,
                  furthest_paragraph_index = 0,
                  resume_reset_epoch = 1,
                  resume_chapter_index = 0,
                  resume_paragraph_index = 0,
                  updated_at_ms = 1800000000000
            WHERE book_id = ?`,
          [BOOK_ID],
        );
        return true;
      },
      saveReaderProgress: async (db, input) => {
        capturedResetEpoch = input.resetEpoch;
        return saveReaderProgress(db, input);
      },
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(true);
    expect(payloads).toHaveLength(1);
    expect(capturedResetEpoch).toBe(0);
    const progress = await driver.getFirst<{
      reset_epoch: number;
      resume_reset_epoch: number;
      resume_chapter_index: number;
      resume_paragraph_index: number;
    }>(
      `SELECT reset_epoch, resume_reset_epoch, resume_chapter_index, resume_paragraph_index
         FROM reading_progress WHERE book_id = ?`,
      [BOOK_ID],
    );
    // 旧轮次保存被拒绝：新轮次（reset_epoch = 1、第 1 章开头）进度保持不被覆盖。
    expect(progress?.reset_epoch).toBe(1);
    expect(progress?.resume_reset_epoch).toBe(1);
    expect(progress?.resume_chapter_index).toBe(0);
    expect(progress?.resume_paragraph_index).toBe(0);
  });

  it('D3：睡眠定时纯会话态，绝不从历史偏好复活旧定时', async () => {
    const driver = await openChapterBook(2);
    await setTtsPreferences(driver, { voiceId: 'luchuan', speed: 0.8, sleepTimer: '30m' });
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () => null,
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(true);
    const payload = payloads[0]!;
    expect(payload.sleepTimerMode).toBe('off');
    expect(payload.sleepTimerMinutes).toBe(0);
    // voiceId / speed 仍正常回退用户偏好。
    expect(payload.voiceId).toBe('luchuan');
    expect(payload.speed).toBe(0.8);
  });

  it('B5c：快照非法 voiceId / speed 回退 DB 用户偏好而非全局默认', async () => {
    const driver = await openChapterBook(2);
    await setTtsPreferences(driver, { voiceId: 'luchuan', speed: 1.2, sleepTimer: 'off' });
    const { deps, payloads } = buildContinueDeps(driver, {
      getPlaybackSnapshot: async () =>
        loadingSnapshot({
          voiceId: 'unknown-voice' as never,
          speed: 9.9 as never,
        }),
    });
    const started = await continueTtsToNextChapterInBackground(
      {
        bookId: BOOK_ID,
        chapterIndex: 0,
        chapterSlot: 0,
        stoppedBySleepTimer: false,
        playbackSessionId: 3,
      },
      deps,
    );
    expect(started).toBe(true);
    const payload = payloads[0]!;
    expect(payload.voiceId).toBe('luchuan');
    expect(payload.speed).toBe(1.2);
    expect(payload.sleepTimerMode).toBe('off');
  });
});

describe('reconcileBackgroundTtsBookOwnership（批次 18G MINOR-04）', () => {
  const initial: BackgroundTtsBookOwnership = { bookId: null, sessionId: null };

  it('A 播放中 → B 接管：清理 A 的跟随意图并记住 B 会话归属', () => {
    const playingA = reconcileBackgroundTtsBookOwnership(initial, {
      state: 'playing',
      bookId: 'book-A',
      playbackSessionId: 11,
    });
    expect(playingA.clearBookId).toBeNull();
    expect(playingA.ownership).toEqual({ bookId: 'book-A', sessionId: 11 });

    const playingB = reconcileBackgroundTtsBookOwnership(playingA.ownership, {
      state: 'loading',
      bookId: 'book-B',
      playbackSessionId: 21,
    });
    expect(playingB.clearBookId).toBe('book-A');
    expect(playingB.ownership).toEqual({ bookId: 'book-B', sessionId: 21 });
  });

  it('随后收到延迟的旧会话 A 事件（含停播）：绝不误清当前 B 归属与意图', () => {
    const onB: BackgroundTtsBookOwnership = { bookId: 'book-B', sessionId: 21 };
    for (const state of ['playing', 'paused', 'loading', 'stopped', 'idle'] as const) {
      const stale = reconcileBackgroundTtsBookOwnership(onB, {
        state,
        bookId: 'book-A',
        playbackSessionId: 11,
      });
      expect(stale.clearBookId).toBeNull();
      expect(stale.ownership).toEqual(onB);
    }
    const staleWithoutSession = reconcileBackgroundTtsBookOwnership(onB, {
      state: 'stopped',
      bookId: 'book-A',
    });
    // 即便旧事件缺会话号：只清理事件自身书号 A，绝不误清当前 B 归属。
    expect(staleWithoutSession.clearBookId).toBe('book-A');
    expect(staleWithoutSession.ownership).toEqual({ bookId: 'book-B', sessionId: 21 });
  });

  it('同书继续播放只更新会话号，不清理该书的跟随意图', () => {
    const next = reconcileBackgroundTtsBookOwnership(
      { bookId: 'book-A', sessionId: 11 },
      { state: 'playing', bookId: 'book-A', playbackSessionId: 12 },
    );
    expect(next.clearBookId).toBeNull();
    expect(next.ownership).toEqual({ bookId: 'book-A', sessionId: 12 });
  });

  it('停播 / 归零清理事件书号并解除归属', () => {
    const stopped = reconcileBackgroundTtsBookOwnership(
      { bookId: 'book-A', sessionId: 11 },
      { state: 'stopped', bookId: 'book-A', playbackSessionId: 11 },
    );
    expect(stopped.clearBookId).toBe('book-A');
    expect(stopped.ownership).toEqual({ bookId: null, sessionId: 11 });

    const idle = reconcileBackgroundTtsBookOwnership(
      { bookId: 'book-A', sessionId: 11 },
      { state: 'idle', bookId: null, playbackSessionId: 12 },
    );
    expect(idle.clearBookId).toBe('book-A');
    expect(idle.ownership).toEqual({ bookId: null, sessionId: 12 });
  });

  it('无书号停播时按当前归属书清理意图', () => {
    const cleared = reconcileBackgroundTtsBookOwnership(
      { bookId: 'book-A', sessionId: 11 },
      { state: 'stopped', bookId: undefined, playbackSessionId: 11 },
    );
    expect(cleared.clearBookId).toBe('book-A');
    expect(cleared.ownership).toEqual({ bookId: null, sessionId: 11 });

    const empty = reconcileBackgroundTtsBookOwnership(initial, {
      state: 'stopped',
      bookId: null,
    });
    expect(empty.clearBookId).toBeNull();
    expect(empty.ownership).toEqual(initial);
  });
});
