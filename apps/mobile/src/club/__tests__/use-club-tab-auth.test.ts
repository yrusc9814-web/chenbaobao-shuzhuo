/**
 * P1-A 回归测试：useClubTab 在无 Token / 401 / not_bound / flushPendingSyncOnce 401 下的状态清理与防遮蔽。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CLUB_UNAUTHORIZED_EMPTY_COPY, resolveClubOverviewEmptyState } from '../view-model';

type StateEntry = { value: unknown };

const harness = vi.hoisted(() => ({
  states: [] as StateEntry[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => unknown }>,
  stateIdx: 0,
  refIdx: 0,
  effectIdx: 0,
  mockDriver: { getAll: vi.fn(async () => []) },
  status: { configured: true, hasToken: true, member: { memberId: 'm-1', role: 'member' } as { memberId: string; role: string } | null },
  cachedOverview: null as Record<string, unknown> | null,
  readCacheHook: null as null | (() => Promise<Record<string, unknown> | null>),
  overviewResult: { ok: false, kind: 'unauthorized', status: 401, errorCode: 'auth.session_ended', message: '失效', lockedUntilMs: null } as Record<string, unknown>,
  sprintResult: { ok: true, data: { sprint: null, memberState: 'none', timer: null, serverNowMs: 1000 } } as Record<string, unknown>,
  pendingCount: 0,
  flushResult: { status: 'synced' } as { status: string },
  onFlush: null as null | (() => void),
  readStatusMock: vi.fn(),
  readCacheMock: vi.fn(),
  fetchOverviewMock: vi.fn(),
  fetchSprintMock: vi.fn(),
  fetchManifestMock: vi.fn(),
  markPokesReadMock: vi.fn(),
  pokeMock: vi.fn(),
  toggleLikeMock: vi.fn(),
  flushMock: vi.fn(),
  onUnreadMock: vi.fn(),
  lastSchedulerOptions: null as null | { onUnauthorized?: (r: unknown) => unknown },
}));

vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const idx = harness.stateIdx++;
    if (harness.states[idx] === undefined) {
      harness.states[idx] = { value: typeof initial === 'function' ? (initial as () => unknown)() : initial };
    }
    const entry = harness.states[idx]!;
    const setState = (next: unknown) => {
      entry.value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(entry.value) : next;
    };
    return [entry.value, setState];
  },
  useRef: (initial: unknown) => {
    const idx = harness.refIdx++;
    if (harness.refs[idx] === undefined) {
      harness.refs[idx] = { current: initial };
    }
    return harness.refs[idx]!;
  },
  useCallback: <T>(fn: T) => fn,
  useMemo: <T>(fn: () => T) => fn(),
  useEffect: (fn: () => unknown, deps?: unknown[]) => {
    const idx = harness.effectIdx++;
    harness.effects[idx] = { fn, deps };
  },
}));

vi.mock('react-native', () => ({
  AppState: { currentState: 'active' },
}));

vi.mock('../../ai', () => ({
  expoSecureSecretStore: {},
}));

vi.mock('../../components', () => ({
  showPillToast: vi.fn(),
}));

vi.mock('../../db/init', () => ({
  getMobileDatabase: () => harness.mockDriver,
  initMobileLocalDatabase: async () => ({ ok: true, driver: harness.mockDriver }),
  getBackgroundDemoSeedState: () => ({ active: false, totalCount: 21 }),
  subscribeBackgroundDemoSeedState: () => () => undefined,
}));

vi.mock('../../db/outbox', () => ({
  countPendingSyncOutbox: async () => harness.pendingCount,
}));

vi.mock('../../sync/club-cache', () => ({
  readClubOverviewCache: (...args: unknown[]) => harness.readCacheMock(...args),
}));

vi.mock('../../sync/club-config-store', () => ({
  readClubSyncStatus: (...args: unknown[]) => harness.readStatusMock(...args),
}));

vi.mock('../../sync/club-session-service', () => ({
  createClubSprint: vi.fn(),
  fetchClubOverview: (...args: unknown[]) => harness.fetchOverviewMock(...args),
  fetchCurrentSprint: (...args: unknown[]) => harness.fetchSprintMock(...args),
  markClubPokesRead: (...args: unknown[]) => harness.markPokesReadMock(...args),
  pokeClubMember: (...args: unknown[]) => harness.pokeMock(...args),
  syncClubNow: vi.fn(async () => ({ status: 'synced' })),
  toggleClubCheckinLike: (...args: unknown[]) => harness.toggleLikeMock(...args),
}));

vi.mock('../../sync/cloud-packs-service', () => ({
  fetchCloudPackManifest: (...args: unknown[]) => harness.fetchManifestMock(...args),
}));

vi.mock('../../sync/pending-sync', () => ({
  createDriverPendingSyncScheduler: (options: { onUnauthorized?: (r: unknown) => unknown }) => {
    harness.lastSchedulerOptions = options;
    return { start: vi.fn(), stop: vi.fn() };
  },
  DEFAULT_PENDING_SYNC_INTERVAL_MS: 20_000,
  flushPendingSyncOnce: (...args: unknown[]) => harness.flushMock(...args),
}));

import { useClubTab } from '../use-club-tab';

function renderHook() {
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effectIdx = 0;
  return useClubTab({
    active: true,
    refreshToken: 0,
    onClubUnreadChange: harness.onUnreadMock,
  });
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makeOverview(clubName = '青藤书院') {
  return {
    ok: true,
    clubName,
    weekStart: '2026-12-21',
    isFrozen: false,
    serverNowMs: 1000,
    shanghaiDate: '2026-12-26',
    leaderboard: [{ memberId: 'm-1', displayName: '书友甲', totalPoints: 10, role: 'member' }],
    feed: [{ checkinId: 'c-1', memberId: 'm-1', displayName: '书友甲', likedByMe: false, likeCount: 0 }],
    unreadPokes: [],
    unreadPokeCount: 0,
  };
}

describe('P1-A：useClubTab 鉴权失效清空与防遮蔽', () => {
  beforeEach(() => {
    harness.states = [];
    harness.refs = [];
    harness.effects = [];
    harness.stateIdx = 0;
    harness.refIdx = 0;
    harness.effectIdx = 0;
    harness.status = { configured: true, hasToken: true, member: { memberId: 'm-1', role: 'member' } };
    harness.cachedOverview = makeOverview();
    harness.readCacheHook = null;
    harness.pendingCount = 0;
    harness.flushResult = { status: 'synced' };
    harness.onFlush = null;
    harness.overviewResult = {
      ok: true,
      status: 200,
      source: 'online',
      data: makeOverview(),
      selfRole: 'member',
    };
    harness.sprintResult = {
      ok: true,
      data: {
        sprint: { sprintId: 's-1', title: '周末赛' },
        memberState: 'none',
        timer: null,
        serverNowMs: 1000,
      },
    };
    harness.readStatusMock.mockReset().mockImplementation(async () => harness.status);
    harness.readCacheMock.mockReset().mockImplementation(async () =>
      harness.readCacheHook ? harness.readCacheHook() : harness.cachedOverview,
    );
    harness.fetchOverviewMock.mockReset().mockImplementation(async () => harness.overviewResult);
    harness.fetchSprintMock.mockReset().mockImplementation(async () => harness.sprintResult);
    harness.fetchManifestMock.mockReset().mockResolvedValue({ ok: true, manifest: { packs: [] } });
    harness.markPokesReadMock.mockReset().mockResolvedValue({ ok: true, data: { ok: true, markedCount: 0 } });
    harness.pokeMock.mockReset().mockResolvedValue({ ok: true, data: { ok: true, pokeId: 'p-1', pokeDate: '2026-12-26' } });
    harness.toggleLikeMock.mockReset().mockImplementation(async (_d: unknown, _s: unknown, checkinId: string, liked: boolean) => ({
      ok: true,
      data: { ok: true, checkinId, liked, likeCount: liked ? 5 : 0 },
    }));
    harness.lastSchedulerOptions = null;
    harness.flushMock.mockReset().mockImplementation(async () => {
      harness.onFlush?.();
      return harness.flushResult;
    });
    harness.onUnreadMock.mockReset();
  });

  it('401 失效时立即清空旧 overview / sprint / likeOverrides，不被残留 overview 遮蔽提示', async () => {
    let hook = renderHook();
    await hook.refreshAll();
    hook = renderHook();
    expect(hook.overview).not.toBeNull();
    expect(hook.sprint).not.toBeNull();
    await hook.handleToggleLike(hook.feedItems[0]!, true);
    hook = renderHook();
    expect(hook.feedItems[0]?.likedByMe).toBe(true);
    expect(hook.feedItems[0]?.likeCount).toBe(5);

    // 切换为 401
    harness.status = { configured: true, hasToken: false, member: { memberId: 'm-1', role: 'member' } };
    harness.overviewResult = {
      ok: false,
      kind: 'unauthorized',
      status: 401,
      errorCode: 'auth.session_ended',
      message: '会话已失效',
      lockedUntilMs: null,
    };
    const outcome = await hook.refreshAll();
    expect(outcome.failure).toBe('unauthorized');

    hook = renderHook();
    expect(hook.overview).toBeNull();
    expect(hook.overviewLoading).toBe(false);
    expect(hook.sprint).toBeNull();
    expect(hook.feedItems).toEqual([]);
    expect(hook.offline).toBe(false);
    expect(hook.overviewFailure).toBe('unauthorized');
    expect(harness.onUnreadMock).toHaveBeenCalledWith(false);

    const empty = resolveClubOverviewEmptyState({
      hasOverview: hook.overview !== null,
      offline: hook.offline,
      overviewFailure: hook.overviewFailure,
    });
    expect(empty.kind).toBe('unauthorized');
    expect(empty.copy).toBe(CLUB_UNAUTHORIZED_EMPTY_COPY);

    // 若后续重新拿到新总览（likeCount: 0），旧 likeOverrides 不应残留污染
    harness.overviewResult = {
      ok: true,
      status: 200,
      source: 'online',
      data: makeOverview('新院'),
      selfRole: 'member',
    };
    await hook.refreshAll();
    hook = renderHook();
    expect(hook.feedItems[0]?.likedByMe).toBe(false);
    expect(hook.feedItems[0]?.likeCount).toBe(0);
  });

  it('flushPendingSyncOnce 先触发 401 清 Token 后 fetchClubOverview 返回 not_bound：清空旧态且不误报 offline', async () => {
    let hook = renderHook();
    await hook.refreshAll();
    hook = renderHook();
    expect(hook.overview).not.toBeNull();

    harness.pendingCount = 1;
    harness.flushResult = { status: 'unauthorized' };
    harness.onFlush = () => {
      harness.status = { configured: true, hasToken: false, member: { memberId: 'm-1', role: 'member' } };
    };
    harness.overviewResult = {
      ok: false,
      kind: 'not_bound',
      status: null,
      errorCode: 'auth.not_bound',
      message: '当前尚未加入书院',
      lockedUntilMs: null,
    };

    const outcome = await hook.refreshAll();
    expect(outcome.failure).toBe('unauthorized');

    hook = renderHook();
    expect(hook.overview).toBeNull();
    expect(hook.overviewLoading).toBe(false);
    expect(hook.sprint).toBeNull();
    expect(hook.offline).toBe(false);
    expect(hook.overviewFailure).toBe('unauthorized');
  });

  it('club.not_bound 且无 member 时清空旧态并退回 bound = false', async () => {
    let hook = renderHook();
    await hook.refreshAll();

    harness.status = { configured: true, hasToken: false, member: null };
    harness.overviewResult = {
      ok: false,
      kind: 'http',
      status: 404,
      errorCode: 'club.not_bound',
      message: '未绑定',
      lockedUntilMs: null,
    };
    const outcome = await hook.refreshAll();
    expect(outcome.failure).toBe('unauthorized');

    hook = renderHook();
    expect(hook.bound).toBe(false);
    expect(hook.overview).toBeNull();
    expect(hook.sprint).toBeNull();
    expect(hook.overviewFailure).toBe('unauthorized');
  });

  it('无 Token 时 loadCacheFirst 不读取旧缓存；读缓存中途 Token 失效也不会回填 overview', async () => {
    // 场景 A：启动时 bound 为 true，但随后 token 已丢失，触发 bound effect (index 3) 执行 loadCacheFirst
    let hook = renderHook();
    harness.status = { configured: true, hasToken: true, member: { memberId: 'm-1', role: 'member' } };
    harness.effects[2]!.fn(); // 读取绑定态 effect
    await flushMicrotasks();
    hook = renderHook();
    expect(hook.bound).toBe(true);

    // Token 丢失后再触发 loadCacheFirst（让 refreshAll 保持 pending 以单独观察 loadCacheFirst）
    harness.status = { configured: true, hasToken: false, member: { memberId: 'm-1', role: 'member' } };
    harness.fetchOverviewMock.mockImplementationOnce(() => new Promise(() => undefined));
    harness.effects[3]!.fn();
    await flushMicrotasks();
    expect(harness.readCacheMock).not.toHaveBeenCalled();
    hook = renderHook();
    expect(hook.overview).toBeNull();

    // 场景 B：读缓存前有 Token，但 readClubOverviewCache 返回前 Token 已被清除
    harness.status = { configured: true, hasToken: true, member: { memberId: 'm-1', role: 'member' } };
    harness.readCacheHook = async () => {
      harness.status = { configured: true, hasToken: false, member: { memberId: 'm-1', role: 'member' } };
      return makeOverview('不应渲染的旧缓存');
    };
    harness.fetchOverviewMock.mockImplementationOnce(() => new Promise(() => undefined));
    harness.effects[3]!.fn();
    await flushMicrotasks();
    expect(harness.readCacheMock).toHaveBeenCalledTimes(1);
    hook = renderHook();
    expect(hook.overview).toBeNull();
  });

  it('403 响应清空旧 overview / sprint 且不误留缓存视图', async () => {
    let hook = renderHook();
    await hook.refreshAll();
    hook = renderHook();
    expect(hook.overview).not.toBeNull();

    harness.overviewResult = {
      ok: false,
      kind: 'http',
      status: 403,
      errorCode: 'club.member_removed',
      message: '已移出书院',
      lockedUntilMs: null,
    };
    const outcome = await hook.refreshAll();
    expect(outcome.failure).toBe('error');

    hook = renderHook();
    expect(hook.overview).toBeNull();
    expect(hook.overviewLoading).toBe(false);
    expect(hook.sprint).toBeNull();
    expect(hook.offline).toBe(false);
    expect(hook.overviewFailure).toBe('server');
  });

  it('A-03：旧 refreshAll 在途期间发生未绑定 / 换代后返回 not_bound，不清空新会话且不继续请求 sprint 或已读接口', async () => {
    let releaseOld!: () => void;
    let oldStarted!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const oldReady = new Promise<void>((resolve) => { oldStarted = resolve; });

    harness.fetchOverviewMock
      .mockImplementationOnce(async () => {
        oldStarted();
        await oldGate;
        return {
          ok: false,
          kind: 'not_bound',
          status: null,
          errorCode: 'auth.not_bound',
          message: '旧请求失效',
          lockedUntilMs: null,
        };
      })
      .mockImplementationOnce(async () => ({
        ok: true,
        status: 200,
        source: 'online',
        data: makeOverview('新会话书院'),
        selfRole: 'member',
      }));

    let hook = renderHook();
    const oldRefresh = hook.refreshAll();
    await oldReady;

    // 模拟新会话重新拉取并成功落盘（refreshSeqRef 前进）
    const newRefresh = hook.refreshAll();
    await newRefresh;
    hook = renderHook();
    expect(hook.overview?.clubName).toBe('新会话书院');
    const sprintCallsAfterNew = harness.fetchSprintMock.mock.calls.length;
    const markReadCallsAfterNew = harness.markPokesReadMock.mock.calls.length;

    releaseOld();
    const oldOutcome = await oldRefresh;
    expect(oldOutcome.failure).toBe('unauthorized');

    hook = renderHook();
    expect(hook.overview?.clubName).toBe('新会话书院');
    expect(harness.fetchSprintMock.mock.calls.length).toBe(sprintCallsAfterNew);
    expect(harness.markPokesReadMock.mock.calls.length).toBe(markReadCallsAfterNew);
  });

  it('A-03：两次重叠 refreshAll 乱序完成时，较旧响应绝不覆盖较新 overview', async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstReady = new Promise<void>((resolve) => { firstStarted = resolve; });

    harness.fetchOverviewMock
      .mockImplementationOnce(async () => {
        firstStarted();
        await firstGate;
        return {
          ok: true,
          status: 200,
          source: 'online',
          data: makeOverview('旧响应书院'),
          selfRole: 'member',
        };
      })
      .mockImplementationOnce(async () => ({
        ok: true,
        status: 200,
        source: 'online',
        data: makeOverview('新响应书院'),
        selfRole: 'member',
      }));

    let hook = renderHook();
    const first = hook.refreshAll();
    await firstReady;

    const second = hook.refreshAll();
    await second;
    hook = renderHook();
    expect(hook.overview?.clubName).toBe('新响应书院');

    releaseFirst();
    await first;
    hook = renderHook();
    expect(hook.overview?.clubName).toBe('新响应书院');
  });

  it('A-02：fetchCloudPackManifest 在 overview 200 后返回 401，立即清空书院视图态', async () => {
    harness.status = { configured: true, hasToken: true, member: { memberId: 'm-1', role: 'admin' } };
    harness.overviewResult = {
      ok: true,
      status: 200,
      source: 'online',
      data: makeOverview('院长书院'),
      selfRole: 'admin',
    };
    harness.fetchManifestMock.mockResolvedValueOnce({
      ok: false,
      kind: 'unauthorized',
      status: 401,
      errorCode: 'auth.session_ended',
      message: '失效',
      lockedUntilMs: null,
    });

    const hook = renderHook();
    const outcome = await hook.refreshAll();
    expect(outcome.failure).toBe('unauthorized');

    const after = renderHook();
    expect(after.overview).toBeNull();
    expect(after.overviewFailure).toBe('unauthorized');
  });

  it('A-02：handlePoke / handleToggleLike / markClubPokesRead 401 及 scheduler onUnauthorized 均清空书院视图态', async () => {
    const unauthorizedErr = {
      ok: false,
      kind: 'unauthorized',
      status: 401,
      errorCode: 'auth.session_ended',
      message: '失效',
      lockedUntilMs: null,
    };

    // 1) handlePoke 401
    {
      let hook = renderHook();
      await hook.refreshAll();
      hook = renderHook();
      expect(hook.overview).not.toBeNull();
      harness.pokeMock.mockResolvedValueOnce(unauthorizedErr);
      await hook.handlePoke({
        rank: 1,
        memberId: 'm-2',
        displayName: '书友乙',
        avatarHue: 100,
        role: 'member',
        dailyPoints: 5,
        sprintBonusPoints: 0,
        totalPoints: 5,
        studyDayCount: 1,
        latestReading: null,
        pokedTodayByMe: false,
      });
      hook = renderHook();
      expect(hook.overview).toBeNull();
      expect(hook.overviewFailure).toBe('unauthorized');
    }

    // 2) handleToggleLike 401
    {
      let hook = renderHook();
      await hook.refreshAll();
      hook = renderHook();
      expect(hook.overview).not.toBeNull();
      harness.toggleLikeMock.mockResolvedValueOnce(unauthorizedErr);
      await hook.handleToggleLike(hook.feedItems[0]!, true);
      hook = renderHook();
      expect(hook.overview).toBeNull();
      expect(hook.overviewFailure).toBe('unauthorized');
    }

    // 3) markClubPokesRead 401
    {
      harness.overviewResult = {
        ok: true,
        status: 200,
        source: 'online',
        data: {
          ...makeOverview('拍一拍书院'),
          unreadPokeCount: 1,
          unreadPokes: [{ pokeId: 'pk-1', displayName: '书友丙', createdAtMs: 1234 }],
        },
        selfRole: 'member',
      };
      harness.markPokesReadMock.mockResolvedValueOnce(unauthorizedErr);
      const hook = renderHook();
      const outcome = await hook.refreshAll();
      expect(outcome.failure).toBe('unauthorized');
      const after = renderHook();
      expect(after.overview).toBeNull();
      expect(after.overviewFailure).toBe('unauthorized');
    }

    // 4) PendingSyncScheduler onUnauthorized
    {
      harness.overviewResult = {
        ok: true,
        status: 200,
        source: 'online',
        data: makeOverview('后台同步书院'),
        selfRole: 'member',
      };
      let hook = renderHook();
      await hook.refreshAll();
      hook = renderHook();
      expect(hook.overview).not.toBeNull();

      harness.status = { configured: true, hasToken: true, member: { memberId: 'm-1', role: 'member' } };
      harness.effects[2]!.fn();
      await flushMicrotasks();
      hook = renderHook();
      harness.effects[4]!.fn();
      await flushMicrotasks();
      expect(harness.lastSchedulerOptions?.onUnauthorized).toBeTypeOf('function');

      // 先模拟仍有 Token（例如已重新绑定）：不应误清
      harness.status = { configured: true, hasToken: true, member: { memberId: 'm-1', role: 'member' } };
      harness.lastSchedulerOptions?.onUnauthorized?.({ status: 'unauthorized' });
      await flushMicrotasks();
      expect(renderHook().overview).not.toBeNull();

      // 再模拟 Token 确实被清：必须清空书院视图态
      harness.status = { configured: true, hasToken: false, member: { memberId: 'm-1', role: 'member' } };
      harness.lastSchedulerOptions?.onUnauthorized?.({ status: 'unauthorized' });
      await flushMicrotasks();
      hook = renderHook();
      expect(hook.overview).toBeNull();
      expect(hook.overviewFailure).toBe('unauthorized');
    }
  });
});
