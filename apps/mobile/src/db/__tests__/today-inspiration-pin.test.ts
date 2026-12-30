/**
 * T-VAN-387-B2 P1-8：今日金句按日 + 轮换下标固定；快照读取保持纯只读不写库。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  APP_META_KEYS,
  readAppMeta,
  readTodayInspirationPin,
  writeTodayInspirationPin,
} from '../app-meta';
import { deleteBookFromLibrary } from '../book-delete';
import { localDateOf } from '../checkin-store';
import { loadPrimaryDemoBookPack } from '../demo-packs';
import { upsertBookPack } from '../book-pack-store';
import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import {
  TODAY_ROTATION_META_KEY,
  bumpTodayRotationIndex,
  daysSinceEpoch,
  readTodaySnapshot,
  shiftLocalDate,
} from '../today-store';
import { buildPackFixture } from './fixtures';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

type InitResultLike =
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly driver: unknown; readonly snapshot: unknown };

const todayHarness = vi.hoisted(() => ({
  states: [] as Array<{ value: unknown }>,
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => unknown }>,
  stateIdx: 0,
  refIdx: 0,
  effectIdx: 0,
  db: null as unknown,
  initResult: { ok: false, error: '开库失败' } as InitResultLike,
  retryResult: { ok: false, error: '开库失败' } as InitResultLike,
  initCalls: 0,
  retryCalls: 0,
  toasts: [] as Array<{ readonly message: string; readonly kind: string }>,
}));

vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const idx = todayHarness.stateIdx++;
    if (todayHarness.states[idx] === undefined) {
      todayHarness.states[idx] = {
        value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
      };
    }
    const entry = todayHarness.states[idx]!;
    const setState = (next: unknown) => {
      entry.value =
        typeof next === 'function'
          ? (next as (previous: unknown) => unknown)(entry.value)
          : next;
    };
    return [entry.value, setState];
  },
  useRef: (initial: unknown) => {
    const idx = todayHarness.refIdx++;
    if (todayHarness.refs[idx] === undefined) {
      todayHarness.refs[idx] = { current: initial };
    }
    return todayHarness.refs[idx]!;
  },
  useCallback: <T>(fn: T) => fn,
  useMemo: <T>(fn: () => T) => fn(),
  useEffect: (fn: () => unknown, deps?: unknown[]) => {
    const idx = todayHarness.effectIdx++;
    todayHarness.effects[idx] = { fn, deps };
  },
}));

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => undefined }),
  },
}));

vi.mock('../../ai', () => ({
  expoSecureSecretStore: {},
}));

vi.mock('../../components', () => ({
  showPillToast: (toast: { readonly message: string; readonly kind: string }) => {
    todayHarness.toasts.push(toast);
  },
}));

vi.mock('../../library/use-library', () => ({
  hasJoinedClub: async () => false,
}));

vi.mock('../init', () => ({
  getMobileDatabase: () => todayHarness.db,
  initMobileLocalDatabase: async () => {
    todayHarness.initCalls += 1;
    return todayHarness.initResult;
  },
  retryMobileLocalDatabaseInit: async () => {
    todayHarness.retryCalls += 1;
    return todayHarness.retryResult;
  },
}));

import { useToday } from '../../today/use-today';

const AS_OF = '2026-12-14';

async function openDemoDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  await upsertBookPack(driver, loadPrimaryDemoBookPack(), {
    sourceType: 'demo_pack',
    nowMs: 1_000,
  });
  return driver;
}

describe('今日金句按日固定', () => {
  it('同一天同一轮换下标命中固定记录；日期 / 下标不符或池中缺失时回落原取模', async () => {
    const driver = await openDemoDriver();
    try {
      const baseline = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const other = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 1 });
      expect(baseline.inspiration).not.toBeNull();
      expect(other.inspiration).not.toBeNull();
      if (baseline.inspiration === null || other.inspiration === null) {
        return;
      }
      expect(baseline.inspiration.inspirationId).not.toBe(other.inspiration.inspirationId);

      const baselineBookId = baseline.inspiration.bookId;

      // 固定到其他金句后，同一日期 + 同一下标优先命中固定记录。
      await writeTodayInspirationPin(driver, {
        localDate: AS_OF,
        rotationIndex: 0,
        bookId: baselineBookId,
        inspirationId: other.inspiration.inspirationId,
      });
      const pinned = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      expect(pinned.inspiration?.inspirationId).toBe(other.inspiration.inspirationId);

      // 日期不匹配：忽略固定记录，回落原取模。
      await writeTodayInspirationPin(driver, {
        localDate: shiftLocalDate(AS_OF, 1),
        rotationIndex: 0,
        bookId: baselineBookId,
        inspirationId: other.inspiration.inspirationId,
      });
      const wrongDate = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      expect(wrongDate.inspiration?.inspirationId).toBe(baseline.inspiration.inspirationId);

      // 轮换下标不匹配：忽略固定记录，回落原取模。
      await writeTodayInspirationPin(driver, {
        localDate: AS_OF,
        rotationIndex: 1,
        bookId: baselineBookId,
        inspirationId: other.inspiration.inspirationId,
      });
      const wrongRotation = await readTodaySnapshot(driver, {
        asOfLocalDate: AS_OF,
        rotationIndex: 0,
      });
      expect(wrongRotation.inspiration?.inspirationId).toBe(baseline.inspiration.inspirationId);

      // 固定记录指向池中不存在的灵感：安全回落原取模。
      await writeTodayInspirationPin(driver, {
        localDate: AS_OF,
        rotationIndex: 0,
        bookId: baselineBookId,
        inspirationId: 'inspiration-does-not-exist',
      });
      const missing = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      expect(missing.inspiration?.inspirationId).toBe(baseline.inspiration.inspirationId);
    } finally {
      await driver.close();
    }
  });

  it('readTodaySnapshot 保持纯只读：不会自行写入 today_inspiration_pin', async () => {
    const driver = await openDemoDriver();
    try {
      await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      expect(await readAppMeta(driver, APP_META_KEYS.todayInspirationPin)).toBeNull();
    } finally {
      await driver.close();
    }
  });
});

/** 构造一本只含一条指定 id / 引文灵感的测试书（用于同 id 跨书隔离与池子扩容回归）。 */
function buildPackWithInspiration(
  packId: string,
  quote: string,
  paragraphIndex = 0,
): unknown {
  const raw = JSON.parse(JSON.stringify(buildPackFixture(packId))) as {
    readonly chapters: { readonly paragraphs: string[] }[];
  };
  raw.chapters[1]!.paragraphs[paragraphIndex] = quote;
  return {
    ...raw,
    inspirations: [
      {
        id: 'insp-01',
        quote,
        note: '固定金句批注',
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex },
      },
    ],
  };
}

describe('M06 今日金句固定记录补齐 bookId', () => {
  it('两本不同书含同名 insp-01 时固定 B 书绝不串句到 A 书；移除 B 书后正常失效回落', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const quoteA = '甲书里的金句。';
      const quoteB = '乙书里的金句。';
      await upsertBookPack(driver, buildPackWithInspiration('book-m06-a', quoteA), {
        sourceType: 'book_pack',
        nowMs: 1_000,
      });
      await upsertBookPack(driver, buildPackWithInspiration('book-m06-b', quoteB), {
        sourceType: 'book_pack',
        nowMs: 2_000,
      });
      // 池按 book_id 升序：[A, B]；选一个取模落在 B（index 1）的日期 + 轮换下标。
      const date = '2026-12-14';
      const rotationIndex = (1 - (daysSinceEpoch(date) % 2) + 2) % 2;
      const pinnedTarget = await readTodaySnapshot(driver, {
        asOfLocalDate: date,
        rotationIndex,
      });
      expect(pinnedTarget.inspiration).toMatchObject({
        bookId: 'book-m06-b',
        inspirationId: 'insp-01',
        quote: quoteB,
      });

      // 固定 B 书的 insp-01：旧格式仅按 inspirationId 匹配会误命中排在前面的 A 书。
      await writeTodayInspirationPin(driver, {
        localDate: date,
        rotationIndex,
        bookId: 'book-m06-b',
        inspirationId: 'insp-01',
      });
      const pinned = await readTodaySnapshot(driver, { asOfLocalDate: date, rotationIndex });
      expect(pinned.inspiration).toMatchObject({
        bookId: 'book-m06-b',
        inspirationId: 'insp-01',
        quote: quoteB,
      });

      // 移除 B 书：固定记录失效并正常回落（池中只剩 A 书）。
      await deleteBookFromLibrary(driver, {
        bookId: 'book-m06-b',
        localDate: date,
        nowMs: Date.now(),
      });
      const fallenBack = await readTodaySnapshot(driver, { asOfLocalDate: date, rotationIndex });
      expect(fallenBack.inspiration).toMatchObject({
        bookId: 'book-m06-a',
        inspirationId: 'insp-01',
        quote: quoteA,
      });
    } finally {
      await driver.close();
    }
  });
});

describe('M07 金句池扩充后点击换一条绝不原地不动', () => {
  it('14 条扩容到 27 条后，2026-11-05 的余数撞车场景顺延取不同金句', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const date = '2026-11-05';
      const rotationBefore = 3;
      const seedRange = async (start: number, end: number): Promise<void> => {
        for (let index = start; index <= end; index += 1) {
          const number = String(index).padStart(2, '0');
          const quote = `第 ${number} 条独立金句。`;
          await upsertBookPack(
            driver,
            buildPackWithInspiration(`pool-${number}`, quote, 0),
            { sourceType: 'book_pack', nowMs: 1_000 + index },
          );
        }
      };
      await seedRange(1, 14);

      const before = await readTodaySnapshot(driver, {
        asOfLocalDate: date,
        rotationIndex: rotationBefore,
      });
      expect(before.inspiration?.totalCount).toBe(14);
      if (before.inspiration === null) {
        throw new Error('缺少初始金句');
      }
      // 固定当前所选（对应 2026-11-05 + rotationIndex=3 的取模落点）。
      await writeTodayInspirationPin(driver, {
        localDate: date,
        rotationIndex: rotationBefore,
        bookId: before.inspiration.bookId,
        inspirationId: before.inspiration.inspirationId,
      });

      // 扩充金句池到 27 条：不撞车时「换一条」的取模索引会回到同一条固定金句。
      await seedRange(15, 27);
      const next = await readTodaySnapshot(driver, {
        asOfLocalDate: date,
        rotationIndex: rotationBefore + 1,
      });
      expect(next.inspiration?.totalCount).toBe(27);
      expect(next.inspiration).not.toBeNull();
      if (next.inspiration === null) {
        throw new Error('缺少换一条结果');
      }
      expect(
        next.inspiration.bookId === before.inspiration.bookId &&
          next.inspiration.inspirationId === before.inspiration.inspirationId,
      ).toBe(false);
      expect(next.inspiration.quote).not.toBe(before.inspiration.quote);
      expect(next.inspiration.bookId).not.toBe(before.inspiration.bookId);
    } finally {
      await driver.close();
    }
  }, 30_000);
});

function resetTodayHarness(): void {
  todayHarness.states = [];
  todayHarness.refs = [];
  todayHarness.effects = [];
  todayHarness.stateIdx = 0;
  todayHarness.refIdx = 0;
  todayHarness.effectIdx = 0;
  todayHarness.db = null;
  todayHarness.initResult = { ok: false, error: '开库失败' };
  todayHarness.retryResult = { ok: false, error: '开库失败' };
  todayHarness.initCalls = 0;
  todayHarness.retryCalls = 0;
  todayHarness.toasts = [];
}

function renderToday(): ReturnType<typeof useToday> {
  todayHarness.stateIdx = 0;
  todayHarness.refIdx = 0;
  todayHarness.effectIdx = 0;
  return useToday();
}

/** 触发 hook 渲染期注册的 boot effect（useToday 中第 3 个 useEffect）。 */
function runTodayBootEffect(): void {
  const effect = todayHarness.effects[2];
  expect(effect).toBeDefined();
  effect?.fn();
}

describe('M08 今日页开库失败恢复与轮换游标补读', () => {
  it('初始开库失败后 refresh 走显式重试并补读真实轮换游标，不用默认 0 覆盖今日金句固定记录', async () => {
    const driver = await openDemoDriver();
    try {
      await bumpTodayRotationIndex(driver); // 真实游标：1
      resetTodayHarness();
      todayHarness.initResult = { ok: false, error: '首次开库失败' };
      todayHarness.retryResult = { ok: true, driver, snapshot: {} };

      renderToday();
      runTodayBootEffect();
      await vi.waitFor(() => {
        expect(renderToday().status).toBe('error');
      });
      expect(todayHarness.initCalls).toBe(1);
      expect(todayHarness.retryCalls).toBe(0);

      // 恢复后显式刷新：走 retryMobileLocalDatabaseInit，拿到驱动后先补读游标 1。
      await renderToday().refresh();
      expect(todayHarness.initCalls).toBe(1);
      expect(todayHarness.retryCalls).toBe(1);
      const after = renderToday();
      expect(after.status).toBe('ready');
      expect(after.errorMessage).toBeNull();
      expect(after.snapshot?.inspiration?.rotationIndex).toBe(1);
      await vi.waitFor(async () => {
        const pin = await readTodayInspirationPin(driver);
        expect(pin?.rotationIndex).toBe(1);
      });
    } finally {
      await driver.close();
    }
  });

  it('初始轮换游标读取失败后 refresh 补读真实游标，刷新结果与固定记录回到真实轮换序号', async () => {
    const driver = await openDemoDriver();
    try {
      await bumpTodayRotationIndex(driver); // 真实游标：1
      let failRotationOnce = true;
      const flakyDriver: SqliteDriver = {
        exec: (sql) => driver.exec(sql),
        run: (sql, params) => driver.run(sql, params),
        getFirst: async (sql, params) => {
          if (
            failRotationOnce &&
            sql.includes('FROM app_meta WHERE key = ?') &&
            params?.[0] === TODAY_ROTATION_META_KEY
          ) {
            failRotationOnce = false;
            throw new Error('模拟轮换游标读取失败');
          }
          return driver.getFirst(sql, params);
        },
        getAll: (sql, params) => driver.getAll(sql, params),
        withTransaction: (work) => driver.withTransaction(work),
        withSavepoint: (work) => driver.withSavepoint(work),
        close: () => driver.close(),
      };

      resetTodayHarness();
      todayHarness.initResult = { ok: true, driver: flakyDriver, snapshot: {} };
      todayHarness.retryResult = { ok: true, driver: flakyDriver, snapshot: {} };

      renderToday();
      runTodayBootEffect();
      await vi.waitFor(() => {
        expect(renderToday().status).toBe('ready');
      });
      // 首次 boot 游标读取失败，fallback 按 0 起读（轮换未水合）。
      expect(renderToday().snapshot?.inspiration?.rotationIndex).toBe(0);

      // refresh 发现游标尚未水合：补读真实游标 1 再 loading 快照。
      await renderToday().refresh();
      const after = renderToday();
      expect(after.status).toBe('ready');
      expect(after.snapshot?.inspiration?.rotationIndex).toBe(1);
      await vi.waitFor(async () => {
        const pin = await readTodayInspirationPin(driver);
        expect(pin?.rotationIndex).toBe(1);
      });
    } finally {
      await driver.close();
    }
  });

  it('已有当日固定金句（真实游标 1）时 boot 读轮换游标失败降级按 0 读取绝不覆盖固定记录；refresh 补读真实游标 1 后展示与固定记录一致', async () => {
    const driver = await openDemoDriver();
    try {
      await bumpTodayRotationIndex(driver); // 真实游标：1
      const today = localDateOf();
      const pinnedSnapshot = await readTodaySnapshot(driver, {
        asOfLocalDate: today,
        rotationIndex: 1,
      });
      expect(pinnedSnapshot.inspiration).not.toBeNull();
      if (pinnedSnapshot.inspiration === null) {
        return;
      }
      const originalPin = {
        localDate: today,
        rotationIndex: 1,
        bookId: pinnedSnapshot.inspiration.bookId,
        inspirationId: pinnedSnapshot.inspiration.inspirationId,
      };
      await writeTodayInspirationPin(driver, originalPin);

      // 降级按 0 读取时金句池会取到另一条灵感，确保本用例确实能抓到覆盖风险。
      const fallbackSnapshot = await readTodaySnapshot(driver, {
        asOfLocalDate: today,
        rotationIndex: 0,
      });
      expect(fallbackSnapshot.inspiration).not.toBeNull();
      expect(fallbackSnapshot.inspiration?.inspirationId).not.toBe(originalPin.inspirationId);

      let failRotationOnce = true;
      const flakyDriver: SqliteDriver = {
        exec: (sql) => driver.exec(sql),
        run: (sql, params) => driver.run(sql, params),
        getFirst: async (sql, params) => {
          if (
            failRotationOnce &&
            sql.includes('FROM app_meta WHERE key = ?') &&
            params?.[0] === TODAY_ROTATION_META_KEY
          ) {
            failRotationOnce = false;
            throw new Error('模拟轮换游标读取失败');
          }
          return driver.getFirst(sql, params);
        },
        getAll: (sql, params) => driver.getAll(sql, params),
        withTransaction: (work) => driver.withTransaction(work),
        withSavepoint: (work) => driver.withSavepoint(work),
        close: () => driver.close(),
      };

      resetTodayHarness();
      todayHarness.initResult = { ok: true, driver: flakyDriver, snapshot: {} };
      todayHarness.retryResult = { ok: true, driver: flakyDriver, snapshot: {} };

      renderToday();
      runTodayBootEffect();
      await vi.waitFor(() => {
        expect(renderToday().status).toBe('ready');
      });
      // boot 游标读取失败降级按 0 读取：展示回落，但绝不把固定记录覆盖成 0。
      expect(renderToday().snapshot?.inspiration?.rotationIndex).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await readTodayInspirationPin(driver)).toEqual(originalPin);

      // refresh 恢复读到真实游标 1：展示与固定记录一致，库中原固定记录仍完好。
      await renderToday().refresh();
      const after = renderToday();
      expect(after.status).toBe('ready');
      expect(after.snapshot?.inspiration?.rotationIndex).toBe(1);
      expect(after.snapshot?.inspiration?.bookId).toBe(originalPin.bookId);
      expect(after.snapshot?.inspiration?.inspirationId).toBe(originalPin.inspirationId);
      expect(await readTodayInspirationPin(driver)).toEqual(originalPin);
    } finally {
      await driver.close();
    }
  });
});
