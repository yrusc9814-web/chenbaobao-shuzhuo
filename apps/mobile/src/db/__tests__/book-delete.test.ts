import { parseAndNormalizeBookPack } from '@glint/core';
import { expect, it } from 'vitest';

import { buildBookRemovalConfirmCopy } from '../../components/book-removal-copy';
import { buildBookRemovalToastMessage } from '../../library/view-model';
import { practiceAnswerKey } from '../../practice/types';
import { APP_META_KEYS, readAppMeta, readDismissedDemoPackIds, writeAppMeta } from '../app-meta';
import {
  canRestoreBuiltinDemoBookOffline,
  deleteBookFromLibrary,
  previewBookRemoval,
} from '../book-delete';
import { importGlintJsonPack, importPastedArticle } from '../book-importer';
import { upsertBookPack } from '../book-pack-store';
import { bootstrapLocalDatabase } from '../bootstrap';
import { writeBookActionCheckin } from '../checkin-store';
import { DEMO_BOOK_PACK_IDS, loadPrimaryDemoBookPack } from '../demo-packs';
import type { SqliteDriver } from '../driver';
import { listBookFavoriteHighlights, softDeleteHighlight, upsertParagraphHighlight } from '../highlight-store';
import { listLibraryBooks } from '../library-store';
import { runLocalMigrations } from '../migrations';
import { ackSyncOutboxEvents } from '../outbox';
import {
  advancePracticeSessionCursor,
  listPracticeScopeBooks,
  loadOrStartPracticeSession,
  loadPracticeSessionSnapshot,
  savePracticeDraft,
  setReviewControl,
  submitObjectiveAttempt,
} from '../practice-store';
import { recordActiveReadingTime, resetReaderProgress, saveReaderProgress } from '../reader-store';
import { listRoleplaySummaries } from '../roleplay-store';
import { readTodaySnapshot } from '../today-store';
import { buildPackFixture } from './fixtures';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const localDate = '2026-12-25';
const nowMs = Date.parse(`${localDate}T12:00:00+08:00`);
const clock = { localDate, nowMs };

async function openDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  return driver;
}

it('永久删除最后一本本地书并清空活跃目录，保留积分、打卡及练习历史', async () => {
  const driver = await openDriver();
  try {
    const book = await upsertBookPack(driver, buildPackFixture('remove-last-book'));
    const bookId = book.bookId;
    // 先以最小书包夹具铺好所有可级联内容，再模拟本地无绑定来源。
    await driver.run("UPDATE books SET source_type = 'epub', pack_id = NULL, pack_version = NULL WHERE id = ?", [bookId]);
    const highlight = await upsertParagraphHighlight(driver, {
      bookId, chapterIndex: 0, paragraphIndex: 0, quote: '先写三个问题再开始读。', note: '个人想法', ...clock,
    });
    const session = await loadOrStartPracticeSession(driver, { ...clock, scopeBookId: bookId });
    const question = session?.questions.find((item) => item.questionId === 'fx-q-1');
    if (session === null || question === undefined) throw new Error('缺少练习题夹具');
    await submitObjectiveAttempt(driver, {
      sessionId: session.snapshot.sessionId,
      bookId,
      questionId: question.questionId,
      selectedOptionIndex: question.correctOptionIndex === 0 ? 1 : 0,
      ...clock,
    });
    await setReviewControl(driver, { bookId, questionId: question.questionId, action: 'pause', ...clock });
    await driver.run("INSERT INTO card_progress VALUES (?, 'fx-card-1', 'understood', ?)", [bookId, nowMs]);
    await writeBookActionCheckin(driver, '阅读后完成打卡', clock);
    await recordActiveReadingTime(driver, { bookId, deltaSeconds: 180, ...clock });
    await saveReaderProgress(driver, { bookId, chapterIndex: 1, paragraphIndex: 0, localScrollOffset: 0, ...clock });
    await ackSyncOutboxEvents(driver, [{
      clientEventId: highlight.clientEventId, ackedSeq: 1, scoringDate: localDate, receivedAtMs: nowMs,
    }]);
    await driver.run(
      `INSERT INTO roleplay_summaries
        (client_event_id, local_seq, book_id, scenario_id, turns, local_date, created_at_ms)
       VALUES ('historical-roleplay', 100, ?, 'fx-rp-1', 3, ?, ?)`, [bookId, localDate, nowMs],
    );
    const historicalTables = [
      'quiz_attempts', 'review_controls', 'card_progress', 'action_checkins',
      'roleplay_summaries', 'daily_reading_logs', 'sync_acked_events',
    ];
    const history = new Map<string, unknown[]>();
    for (const table of historicalTables) {
      const rows = await driver.getAll(`SELECT * FROM ${table}`);
      expect(rows.length, table).toBeGreaterThan(0);
      history.set(table, rows);
    }
    const allOutboxBefore = await driver.getAll<{
      client_event_id: string;
      event_type: string;
      delivery_state: string;
    }>('SELECT client_event_id, event_type, delivery_state FROM sync_outbox ORDER BY local_seq');
    const keptOutboxBefore = allOutboxBefore.filter(
      (row) => row.delivery_state !== 'pending' || !row.event_type.startsWith('reading_progress_'),
    );
    expect(allOutboxBefore.length).toBeGreaterThan(keptOutboxBefore.length);
    const before = await readTodaySnapshot(driver, { asOfLocalDate: localDate, nowMs });
    expect(before.todayPoints).toBeGreaterThan(0);
    expect(await previewBookRemoval(driver, bookId)).toMatchObject({
      mode: 'permanent', highlightCount: 1, sharedHighlightCount: 0,
    });
    expect(await deleteBookFromLibrary(driver, { bookId: 'missing', ...clock })).toEqual({ deleted: false });
    expect(await deleteBookFromLibrary(driver, { bookId, ...clock })).toEqual({
      deleted: true,
      canRestoreBuiltinOffline: false,
    });
    expect(await deleteBookFromLibrary(driver, { bookId, ...clock })).toEqual({ deleted: false });
    expect(await previewBookRemoval(driver, bookId)).toBeNull();
    for (const table of [
      'books', 'chapters', 'reading_progress', 'highlights', 'highlight_notes',
      'questions', 'knowledge_cards', 'inspirations', 'roleplay_scenarios',
    ]) {
      expect(await driver.getAll(`SELECT * FROM ${table}`), table).toEqual([]);
    }
    for (const [table, rows] of history) {
      expect(await driver.getAll(`SELECT * FROM ${table}`), table).toEqual(rows);
    }
    expect(await listLibraryBooks(driver)).toEqual([]);
    expect(await listBookFavoriteHighlights(driver)).toEqual([]);
    expect(await listPracticeScopeBooks(driver)).toEqual([]);
    expect(await loadOrStartPracticeSession(driver, clock)).toBeNull();
    expect(await readTodaySnapshot(driver, { asOfLocalDate: localDate, nowMs })).toMatchObject({
      activeBookCount: 0, recommendation: null, inspiration: null, todayPoints: before.todayPoints,
    });
    expect(await saveReaderProgress(driver, { bookId, chapterIndex: 0, paragraphIndex: 1, localScrollOffset: 0, ...clock }))
      .toMatchObject({ applied: false, queuedResume: false, queuedFurthest: false });
    await resetReaderProgress(driver, { bookId, ...clock });
    expect(await driver.getAll('SELECT * FROM reading_progress')).toEqual([]);
    // 历史账本与已确认事件原样保留；待推的私密阅读进度事件已被撤销。
    expect(
      await driver.getAll(
        'SELECT client_event_id, event_type, delivery_state FROM sync_outbox ORDER BY local_seq',
      ),
    ).toEqual(keptOutboxBefore);
  } finally {
    await driver.close();
  }
});

it('D08 移除云书时可撤销已归档章与缩短章的共享，保留锚点和双槽批注', async () => {
  const driver = await openDriver();
  try {
    const { bookId } = await upsertBookPack(driver, buildPackFixture('remove-cloud-book'));
    const highlightIds: string[] = [];
    for (const chapterIndex of [0, 1]) {
      const input = { bookId, chapterIndex, paragraphIndex: 1, quote: '原始划线', ...clock };
      const saved = await upsertParagraphHighlight(driver, { ...input, sharedToClub: true, note: '个人想法' });
      await upsertParagraphHighlight(driver, {
        ...input, highlightId: saved.highlightId, noteSource: 'ai_companion', note: '陪读批注',
      });
      highlightIds.push(saved.highlightId);
    }
    const oldHighlight = await upsertParagraphHighlight(driver, {
      bookId, chapterIndex: 0, paragraphIndex: 0, quote: '已撤下的划线', sharedToClub: true, ...clock,
    });
    await softDeleteHighlight(driver, { highlightId: oldHighlight.highlightId, ...clock });
    await driver.run('UPDATE chapters SET archived = 1 WHERE book_id = ? AND chapter_index = 0', [bookId]);
    await driver.run("UPDATE chapters SET paragraphs_json = '[\"短\"]', paragraph_count = 1 WHERE book_id = ? AND chapter_index = 1", [bookId]);
    await driver.run('UPDATE highlights SET detached_to_chapter_summary = 1 WHERE id = ?', [highlightIds[0]!]);
    await driver.run(
      `INSERT INTO club_peer_highlights_cache
       (pack_id, highlight_id, member_id, display_name, avatar_hue, chapter_index, paragraph_index,
        chapter_content_hash, quote, updated_at_ms)
       VALUES (?, 'peer-highlight', 'peer', '书友', 1, 0, 0, 'hash', '引文', ?)`, [bookId, nowMs],
    );
    await resetReaderProgress(driver, { bookId, ...clock });
    await driver.run(
      `INSERT INTO roleplay_summaries
        (client_event_id, local_seq, book_id, scenario_id, turns, local_date, created_at_ms)
       VALUES ('cloud-roleplay-history', 100, ?, 'fx-rp-1', 3, ?, ?)`, [bookId, localDate, nowMs],
    );
    const chapterSql = 'SELECT id, chapter_index, paragraph_count, content_hash, archived FROM chapters ORDER BY chapter_index';
    const chapters = await driver.getAll(chapterSql);
    const notes = await driver.getAll('SELECT * FROM highlight_notes ORDER BY id');
    const questions = await driver.getAll('SELECT * FROM questions ORDER BY id');
    const progress = await driver.getFirst('SELECT * FROM reading_progress');
    const previousSeq = await driver.getFirst<{ seq: number }>('SELECT MAX(local_seq) AS seq FROM sync_outbox');
    expect(await previewBookRemoval(driver, bookId)).toMatchObject({
      mode: 'remove_local', highlightCount: 2, sharedHighlightCount: 2,
    });
    expect(await deleteBookFromLibrary(driver, { bookId, unshareClubHighlights: true, ...clock }))
      .toEqual({ deleted: true, canRestoreBuiltinOffline: false });
    expect(await driver.getFirst('SELECT archived FROM books WHERE id = ?', [bookId])).toMatchObject({ archived: 1 });
    expect(await deleteBookFromLibrary(driver, { bookId, ...clock })).toEqual({ deleted: false });
    expect(await driver.getAll(chapterSql)).toEqual(chapters);
    expect(await driver.getAll('SELECT DISTINCT paragraphs_json FROM chapters')).toEqual([{ paragraphs_json: '[]' }]);
    expect(await driver.getAll('SELECT * FROM club_peer_highlights_cache')).toEqual([]);
    expect(await driver.getAll('SELECT * FROM highlight_notes ORDER BY id')).toEqual(notes);
    expect(await driver.getAll('SELECT * FROM questions ORDER BY id')).toEqual(questions);
    expect(await listRoleplaySummaries(driver)).toEqual([
      expect.objectContaining({ bookId, bookTitle: '测试书包' }),
    ]);
    expect(await driver.getAll(
      `SELECT shared_to_club, detached_to_chapter_summary, deleted_at_ms
         FROM highlights WHERE deleted_at_ms IS NULL ORDER BY chapter_index`,
    )).toEqual([
      { shared_to_club: 0, detached_to_chapter_summary: 1, deleted_at_ms: null },
      { shared_to_club: 0, detached_to_chapter_summary: 0, deleted_at_ms: null },
    ]);
    const outbox = await driver.getAll<{ event_type: string; payload_json: string }>(
      'SELECT event_type, payload_json FROM sync_outbox WHERE local_seq > ? ORDER BY local_seq', [previousSeq!.seq],
    );
    expect(outbox.map(({ event_type }) => event_type)).toEqual(['highlight_upsert', 'highlight_upsert']);
    for (const { payload_json } of outbox) {
      expect(JSON.parse(payload_json)).toMatchObject({
        packId: bookId, packVersion: 1, paragraphIndex: 1, quote: '原始划线',
        sharedToClub: false, userNote: '个人想法', aiCompanionNote: '陪读批注',
      });
    }
    expect(await listLibraryBooks(driver)).toEqual([]);
    expect(await listPracticeScopeBooks(driver)).toEqual([]);
    expect(await listBookFavoriteHighlights(driver)).toEqual([]);
    expect(await saveReaderProgress(driver, { bookId, chapterIndex: 1, paragraphIndex: 1, localScrollOffset: 0, ...clock }))
      .toMatchObject({ applied: false, resetEpoch: 1 });
    await resetReaderProgress(driver, { bookId, ...clock });
    expect(await driver.getFirst('SELECT * FROM reading_progress')).toEqual(progress);
    expect(await driver.getAll('SELECT local_seq FROM sync_outbox WHERE local_seq > ?', [previousSeq!.seq])).toHaveLength(2);
  } finally {
    await driver.close();
  }
});

it('D01 同版重装与后续复章完整回填正文，并保留未重练题目的 stale', async () => {
  const driver = await openDriver();
  try {
    const { pack: first } = parseAndNormalizeBookPack(buildPackFixture('restore-chapters'));
    const { bookId } = await upsertBookPack(driver, first);
    const chapterIds = first.chapters!.map((chapter) => chapter.id);
    const second = { ...first, packVersion: 2, chapters: first.chapters!.slice(0, 1) };
    expect((await upsertBookPack(driver, second)).action).toBe('upgraded');
    await driver.run('UPDATE questions SET stale = 1 WHERE book_id = ? AND id = ?', [bookId, 'fx-q-1']);
    await deleteBookFromLibrary(driver, { bookId, ...clock });
    expect((await upsertBookPack(driver, second)).action).toBe('inserted');
    expect(await driver.getAll('SELECT id, archived, paragraphs_json FROM chapters ORDER BY chapter_index')).toEqual([
      { id: chapterIds[0], archived: 0, paragraphs_json: JSON.stringify(first.chapters![0]!.paragraphs) },
      { id: chapterIds[1], archived: 1, paragraphs_json: '[]' },
    ]);
    expect((await upsertBookPack(driver, { ...first, packVersion: 3 })).action).toBe('upgraded');
    for (const chapter of first.chapters!) {
      expect(await driver.getFirst('SELECT * FROM chapters WHERE book_id = ? AND id = ?', [bookId, chapter.id]))
        .toMatchObject({
          chapter_index: chapter.index, title: chapter.title, archived: 0,
          paragraphs_json: JSON.stringify(chapter.paragraphs), paragraph_count: chapter.paragraphs.length,
          char_count: chapter.paragraphs.reduce((count, paragraph) => count + Array.from(paragraph).length, 0),
        });
    }
    expect(await driver.getFirst('SELECT stale FROM questions WHERE book_id = ? AND id = ?', [bookId, 'fx-q-1']))
      .toMatchObject({ stale: 1 });
    await driver.run("UPDATE chapters SET paragraphs_json = '[]' WHERE book_id = ? AND id = ?", [bookId, chapterIds[0]!]);
    expect((await upsertBookPack(driver, { ...first, packVersion: 3 })).action).toBe('upgraded');
    expect(await driver.getFirst('SELECT paragraphs_json FROM chapters WHERE book_id = ? AND id = ?', [bookId, chapterIds[0]!]))
      .toMatchObject({ paragraphs_json: JSON.stringify(first.chapters![0]!.paragraphs) });
  } finally {
    await driver.close();
  }
});

it('归档本地空壳可升级为纯练习书，再用完整书包恢复正文和来源', async () => {
  const driver = await openDriver();
  try {
    const { pack } = parseAndNormalizeBookPack(buildPackFixture('archived-local-shell'));
    const { bookId } = await upsertBookPack(driver, pack);
    await driver.run("UPDATE books SET source_type = 'epub' WHERE id = ?", [bookId]);
    await deleteBookFromLibrary(driver, { bookId, ...clock });
    const { chapters, ...exercises } = pack;
    const result = await importGlintJsonPack(driver, exercises, { nowMs });
    expect(result).toMatchObject({ kind: 'upserted', bookId, action: 'inserted' });
    expect((await listLibraryBooks(driver))[0]).toMatchObject({ id: bookId, chapterCount: 0 });
    expect(await driver.getAll('SELECT DISTINCT archived, paragraphs_json FROM chapters')).toEqual([
      { archived: 1, paragraphs_json: '[]' },
    ]);
    await deleteBookFromLibrary(driver, { bookId, ...clock });
    await driver.run("UPDATE books SET source_type = 'epub' WHERE id = ?", [bookId]);
    expect((await upsertBookPack(driver, { ...pack, packVersion: 2 })).action).toBe('upgraded');
    expect((await listLibraryBooks(driver))[0]).toMatchObject({
      id: bookId, sourceType: 'book_pack', chapterCount: chapters?.length,
    });
  } finally {
    await driver.close();
  }
});

it('D10 跨书断点和草稿在提交时按书清理，失败回滚保留内存练习', async () => {
  const driver = await openDriver();
  try {
    const first = (await upsertBookPack(driver, buildPackFixture('draft-book'))).bookId;
    const second = (await upsertBookPack(driver, buildPackFixture('draft-book-other'))).bookId;
    const questionId = 'fx-q-3';
    const seeds = [{ bookId: first, questionId }, { bookId: second, questionId }];
    const regular = await loadOrStartPracticeSession(driver, { ...clock, seedQuestions: seeds, limit: 2 });
    const drill = await loadOrStartPracticeSession(driver, { ...clock, seedQuestions: seeds, drill: true, limit: 2 });
    if (regular === null || drill === null) throw new Error('缺少跨书练习夹具');
    expect(regular.snapshot).toMatchObject({ scopeBookId: null, items: expect.arrayContaining(seeds) });
    expect(drill.snapshot).toMatchObject({ scopeBookId: null, items: expect.arrayContaining(seeds) });
    for (const { bookId } of seeds) {
      await savePracticeDraft(driver, {
        sessionId: regular.snapshot.sessionId, bookId, questionId, text: `草稿 ${bookId}`, nowMs,
      });
    }
    const validDrafts = JSON.parse((await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts))!) as Record<string, unknown>;
    expect(Object.keys(validDrafts)).toHaveLength(2);
    const unrelatedDrafts = {
      [practiceAnswerKey(second, questionId)]: validDrafts[practiceAnswerKey(second, questionId)],
      [practiceAnswerKey(second, 'older-draft')]: { text: '旧格式草稿' },
    };
    const beforeDrafts = JSON.stringify({ ...validDrafts, ...unrelatedDrafts });
    await writeAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts, beforeDrafts, nowMs);
    await driver.exec(`CREATE TRIGGER refuse_practice_cleanup BEFORE DELETE ON app_meta
      WHEN OLD.key = 'practice_active_session' BEGIN SELECT RAISE(ABORT, 'forced cleanup failure'); END`);
    await expect(deleteBookFromLibrary(driver, { bookId: first, ...clock })).rejects.toThrow('forced cleanup failure');
    expect(await previewBookRemoval(driver, first)).toMatchObject({ bookId: first });
    expect(await loadPracticeSessionSnapshot(driver)).toMatchObject({ sessionId: regular.snapshot.sessionId });
    expect(await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts)).toBe(beforeDrafts);
    const advance = { sessionId: drill.snapshot.sessionId, nextIndex: 1, nowMs };
    await expect(advancePracticeSessionCursor(driver, advance)).resolves.toMatchObject({ currentIndex: 1 });
    await driver.exec('DROP TRIGGER refuse_practice_cleanup');
    await expect(deleteBookFromLibrary(driver, { bookId: first, ...clock })).resolves.toEqual({
      deleted: true,
      canRestoreBuiltinOffline: false,
    });
    expect(await loadPracticeSessionSnapshot(driver)).toBeNull();
    expect(JSON.parse((await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts))!)).toEqual(unrelatedDrafts);
    await expect(advancePracticeSessionCursor(driver, advance)).rejects.toThrow();
  } finally {
    await driver.close();
  }
});

it('D10 种子升级跳过移除的示范书，主动重装后恢复', async () => {
  const driver = await openNodeSqliteTestDriver();
  try {
    const [bookId] = DEMO_BOOK_PACK_IDS;
    await bootstrapLocalDatabase(driver);
    await deleteBookFromLibrary(driver, { bookId, ...clock });
    await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion, 'older-seed-version', nowMs);
    expect(await bootstrapLocalDatabase(driver)).toMatchObject({ seedRan: true, seededBookCount: 0 });
    expect(await previewBookRemoval(driver, bookId)).toBeNull();
    expect([...await readDismissedDemoPackIds(driver)]).toEqual([bookId]);
    await importGlintJsonPack(driver, loadPrimaryDemoBookPack(), { nowMs });
    expect(await previewBookRemoval(driver, bookId)).toMatchObject({ bookId });
    expect([...await readDismissedDemoPackIds(driver)]).toEqual([]);
  } finally {
    await driver.close();
  }
});

it('移除本地绑定书时固化待同步的书包身份，保留已有共享与记录', async () => {
  const driver = await openDriver();
  try {
    const book = await importPastedArticle(driver, { title: '本地正文', content: '第一段原文。\n\n第二段原文。' });
    await saveReaderProgress(driver, { bookId: book.id, chapterIndex: 0, paragraphIndex: 1, localScrollOffset: 0, ...clock });
    await driver.run('UPDATE books SET pack_id = ?, pack_version = 1 WHERE id = ?', ['bound-exercises', book.id]);
    const { highlightId } = await upsertParagraphHighlight(driver, {
      bookId: book.id, chapterIndex: 0, paragraphIndex: 0, quote: '第一段原文。', sharedToClub: true, ...clock,
    });
    expect(await previewBookRemoval(driver, book.id)).toMatchObject({
      mode: 'remove_local', sourceType: 'pasted_article', packId: 'bound-exercises', sharedHighlightCount: 1,
    });
    const selectProgressEvents = `SELECT client_event_id, local_seq, historical, event_type, payload_json
      FROM sync_outbox WHERE event_type LIKE 'reading_progress_%' ORDER BY local_seq`;
    const before = await driver.getAll<{ payload_json: string }>(selectProgressEvents);
    expect(before).toHaveLength(2);
    await deleteBookFromLibrary(driver, { bookId: book.id, ...clock });
    const after = await driver.getAll<{ payload_json: string }>(selectProgressEvents);
    expect(after.map(({ payload_json, ...row }) => ({ ...row, payload: JSON.parse(payload_json) })))
      .toEqual(before.map(({ payload_json, ...row }) => ({
        ...row, payload: { ...JSON.parse(payload_json), bookId: 'bound-exercises' },
      })));
    expect(await driver.getFirst('SELECT shared_to_club FROM highlights WHERE id = ?', [highlightId]))
      .toMatchObject({ shared_to_club: 1 });
    expect(await driver.getFirst('SELECT archived FROM books WHERE id = ?', [book.id])).toMatchObject({ archived: 1 });
  } finally {
    await driver.close();
  }
});

it('永久删除纯本地书时撤销该书待推私密划线与进度，保留账本与其他书的出站事件', async () => {
  const driver = await openDriver();
  try {
    const localBook = await importPastedArticle(driver, {
      title: '纯本地私密笔记书',
      content: '第一段私密正文。\n\n第二段私密正文。',
    });
    const otherBook = await importPastedArticle(driver, {
      title: '另一本保留的书',
      content: '其他书第一段。\n\n其他书第二段。',
    });

    // 目标书：离线创建带 quote/userNote 的待推划线 + 待推阅读进度 + 离线删除的划线。
    await upsertParagraphHighlight(driver, {
      bookId: localBook.id,
      chapterIndex: 0,
      paragraphIndex: 0,
      quote: '第一段私密正文。',
      note: '私密感悟内容',
      ...clock,
    });
    const deletedOffline = await upsertParagraphHighlight(driver, {
      bookId: localBook.id,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '第二段私密正文。',
      note: '很快删掉的笔记',
      ...clock,
    });
    await softDeleteHighlight(driver, { highlightId: deletedOffline.highlightId, ...clock });
    await saveReaderProgress(driver, {
      bookId: localBook.id,
      chapterIndex: 0,
      paragraphIndex: 1,
      localScrollOffset: 0,
      ...clock,
    });
    await resetReaderProgress(driver, { bookId: localBook.id, ...clock });

    // 目标书：待推积分 / 学习账本事件（必须保留）。
    await writeBookActionCheckin(driver, '打卡记录保留', clock);
    await driver.run(
      `INSERT INTO sync_outbox
         (client_event_id, event_type, schema_version, local_date, historical,
          payload_json, created_at_ms, origin, delivery_state)
       VALUES ('local-quiz-evt', 'quiz_attempt', 1, ?, 0, ?, ?, 'local', 'pending')`,
      [
        localDate,
        JSON.stringify({
          bookId: localBook.id,
          questionId: 'q-1',
          questionType: 'single_choice',
          status: 'graded',
          isCorrect: true,
          aiScore: null,
          selfRatedMastered: false,
        }),
        nowMs,
      ],
    );

    // 另一本书：待推划线与进度（必须完好无损）。
    await upsertParagraphHighlight(driver, {
      bookId: otherBook.id,
      chapterIndex: 0,
      paragraphIndex: 0,
      quote: '其他书第一段。',
      note: '保留的感悟',
      ...clock,
    });
    await saveReaderProgress(driver, {
      bookId: otherBook.id,
      chapterIndex: 0,
      paragraphIndex: 1,
      localScrollOffset: 0,
      ...clock,
    });

    expect(await deleteBookFromLibrary(driver, { bookId: localBook.id, ...clock })).toEqual({
      deleted: true,
      canRestoreBuiltinOffline: false,
    });

    const remainingOutbox = await driver.getAll<{
      client_event_id: string;
      event_type: string;
      payload_json: string;
    }>('SELECT client_event_id, event_type, payload_json FROM sync_outbox ORDER BY local_seq');

    // 该书私密划线与进度事件全部被移除。
    const leaked = remainingOutbox.filter((row) => {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      const isPrivate = [
        'highlight_upsert',
        'highlight_delete',
        'reading_progress_resume',
        'reading_progress_furthest',
        'reading_progress_reset',
      ].includes(row.event_type);
      return (
        isPrivate &&
        (payload.bookId === localBook.id || payload.highlightId === deletedOffline.highlightId)
      );
    });
    expect(leaked).toEqual([]);

    // 账本事件与其他书事件完好保留。
    expect(remainingOutbox.some((row) => row.event_type === 'action_checkin')).toBe(true);
    expect(remainingOutbox.some((row) => row.client_event_id === 'local-quiz-evt')).toBe(true);
    expect(
      remainingOutbox.some((row) => {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        return row.event_type === 'highlight_upsert' && payload.bookId === otherBook.id;
      }),
    ).toBe(true);
    expect(
      remainingOutbox.some((row) => {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        return row.event_type === 'reading_progress_resume' && payload.bookId === otherBook.id;
      }),
    ).toBe(true);
  } finally {
    await driver.close();
  }
});

it('B01 纯函数：恢复资格按目录版本、来源与同 pack_id 归档冲突严格判定', () => {
  const packId = 'book-10-guan-jian-dui-hua';
  expect(
    canRestoreBuiltinDemoBookOffline({
      sourceType: 'demo_pack',
      packId,
      packVersion: 2,
      packRows: [
        { source_type: 'demo_pack', pack_version: 2, archived: 0 },
      ],
    }),
  ).toBe(true);
  expect(
    canRestoreBuiltinDemoBookOffline({
      sourceType: 'demo_pack',
      packId,
      packVersion: 3,
      packRows: [],
    }),
  ).toBe(false);
  expect(
    canRestoreBuiltinDemoBookOffline({
      sourceType: 'book_pack',
      packId,
      packVersion: 2,
      packRows: [],
    }),
  ).toBe(false);
  expect(
    canRestoreBuiltinDemoBookOffline({
      sourceType: 'demo_pack',
      packId,
      packVersion: 2,
      packRows: [
        { source_type: 'demo_pack', pack_version: 2, archived: 1 },
        { source_type: 'epub', pack_version: 2, archived: 1 },
      ],
    }),
  ).toBe(false);
  expect(
    canRestoreBuiltinDemoBookOffline({
      sourceType: 'demo_pack',
      packId,
      packVersion: 2,
      packRows: [
        { source_type: 'demo_pack', pack_version: 2, archived: 0 },
        { source_type: 'demo_pack', pack_version: 3, archived: 1 },
      ],
    }),
  ).toBe(false);
});

it('B01：v2 内置书升级到 v3 完整书包后不再承诺离线找回，原版 v2 仍可找回', async () => {
  const driver = await openDriver();
  try {
    const rawV2 = loadPrimaryDemoBookPack();
    const packId = DEMO_BOOK_PACK_IDS[0];
    await upsertBookPack(driver, rawV2, { sourceType: 'demo_pack', nowMs: 1_000 });

    const v2Preview = await previewBookRemoval(driver, packId);
    expect(v2Preview).toMatchObject({
      mode: 'remove_local',
      sourceType: 'demo_pack',
      packId,
      canRestoreBuiltinOffline: true,
    });
    if (v2Preview === null) {
      throw new Error('缺少 v2 预览');
    }
    const v2Copy = buildBookRemovalConfirmCopy(v2Preview);
    expect(v2Copy).toMatchObject({ confirmLabel: '先收起' });
    expect(v2Copy.body).toContain('一键离线找回');
    expect(
      buildBookRemovalToastMessage({
        mode: v2Preview.mode,
        packId: v2Preview.packId,
        canRestoreBuiltinOffline: v2Preview.canRestoreBuiltinOffline,
      }),
    ).toBe('已先收起这本书，随时可在书房底部找回');

    // 升级到 v3 完整书包：同 packId / demo_pack，但 pack_version=3 高于目录期望 2。
    const rawV3 = JSON.parse(JSON.stringify(rawV2)) as { packVersion: number };
    rawV3.packVersion = 3;
    const upgraded = await upsertBookPack(driver, rawV3, {
      sourceType: 'demo_pack',
      nowMs: 2_000,
    });
    expect(upgraded.action).not.toBe('unchanged');
    expect(
      await driver.getFirst<{ pack_version: number }>(
        'SELECT pack_version FROM books WHERE id = ?',
        [packId],
      ),
    ).toEqual({ pack_version: 3 });

    const v3Preview = await previewBookRemoval(driver, packId);
    expect(v3Preview).toMatchObject({
      mode: 'remove_local',
      sourceType: 'demo_pack',
      packId,
      canRestoreBuiltinOffline: false,
    });
    if (v3Preview === null) {
      throw new Error('缺少 v3 预览');
    }
    const v3Copy = buildBookRemovalConfirmCopy(v3Preview);
    expect(v3Copy).toMatchObject({
      title: `从本机移除《${v3Preview.title}》？`,
      confirmLabel: '从本机移除',
    });
    expect(v3Copy.body).not.toContain('一键离线找回');
    expect(
      buildBookRemovalToastMessage({
        mode: v3Preview.mode,
        packId: v3Preview.packId,
        canRestoreBuiltinOffline: v3Preview.canRestoreBuiltinOffline,
      }),
    ).toBe('已从本机移除这本书');

    // 删除事务内按实际被删行重新校验，同样返回不可离线找回。
    expect(await deleteBookFromLibrary(driver, { bookId: packId, ...clock })).toEqual({
      deleted: true,
      canRestoreBuiltinOffline: false,
    });
  } finally {
    await driver.close();
  }
}, 30_000);

it('B01-R2：v2 预览为可离线找回后升级 v3，带旧期望删除返回 stale 且章节正文与归档态完好', async () => {
  const driver = await openDriver();
  try {
    const rawV2 = loadPrimaryDemoBookPack();
    const packId = DEMO_BOOK_PACK_IDS[0];
    await upsertBookPack(driver, rawV2, { sourceType: 'demo_pack', nowMs: 1_000 });

    const v2Preview = await previewBookRemoval(driver, packId);
    expect(v2Preview).toMatchObject({
      mode: 'remove_local',
      sourceType: 'demo_pack',
      packId,
      canRestoreBuiltinOffline: true,
    });
    if (v2Preview === null) {
      throw new Error('缺少 v2 预览');
    }

    const chaptersBefore = await driver.getFirst<{ count: number; sample: string | null }>(
      "SELECT COUNT(*) AS count, MAX(paragraphs_json) AS sample FROM chapters WHERE book_id = ? AND paragraphs_json <> '[]'",
      [packId],
    );
    expect(chaptersBefore?.count ?? 0).toBeGreaterThan(0);
    expect(chaptersBefore?.sample ?? '').not.toBe('[]');

    // 升级到 v3 完整书包：同 packId / demo_pack，但 pack_version=3 高于目录期望 2。
    const rawV3 = JSON.parse(JSON.stringify(rawV2)) as { packVersion: number };
    rawV3.packVersion = 3;
    await upsertBookPack(driver, rawV3, { sourceType: 'demo_pack', nowMs: 2_000 });

    // 带 v2 的旧期望调用删除：事务内发现离线找回资格已变为 false，返回 stale 且不作任何清理。
    expect(
      await deleteBookFromLibrary(driver, {
        bookId: packId,
        ...clock,
        expectedMode: v2Preview.mode,
        expectedCanRestoreBuiltinOffline: v2Preview.canRestoreBuiltinOffline,
      }),
    ).toEqual({ deleted: false, stale: true });

    expect(
      await driver.getFirst<{ archived: number; pack_version: number }>(
        'SELECT archived, pack_version FROM books WHERE id = ?',
        [packId],
      ),
    ).toEqual({ archived: 0, pack_version: 3 });
    const chaptersAfter = await driver.getFirst<{ count: number; sample: string | null }>(
      "SELECT COUNT(*) AS count, MAX(paragraphs_json) AS sample FROM chapters WHERE book_id = ? AND paragraphs_json <> '[]'",
      [packId],
    );
    expect(chaptersAfter).toEqual(chaptersBefore);
    expect((await readDismissedDemoPackIds(driver)).has(packId)).toBe(false);

    // 带最新 v3 预览期望重试：正常从本机移除，返回不可离线找回。
    const v3Preview = await previewBookRemoval(driver, packId);
    expect(v3Preview).toMatchObject({ mode: 'remove_local', canRestoreBuiltinOffline: false });
    expect(
      await deleteBookFromLibrary(driver, {
        bookId: packId,
        ...clock,
        expectedMode: v3Preview?.mode,
        expectedCanRestoreBuiltinOffline: v3Preview?.canRestoreBuiltinOffline,
      }),
    ).toEqual({ deleted: true, canRestoreBuiltinOffline: false });
  } finally {
    await driver.close();
  }
}, 30_000);
