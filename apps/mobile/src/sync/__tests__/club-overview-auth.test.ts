/**
 * P1-A 回归测试：club_overview_cache / fetchClubOverview 鉴权清理与防泄露链路。
 */
import { describe, expect, it } from 'vitest';

import { writeBookActionCheckin } from '../../db/checkin-store';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import {
  bindClubSession,
  clearClubSessionToken,
  readClubMemberProfile,
  readClubSessionToken,
} from '../club-config-store';
import {
  clearAllClubOverviewCache,
  readClubOverviewCache,
  readClubPeerHighlightsCache,
  saveClubOverviewCache,
  saveClubPeerHighlightsCache,
} from '../club-cache';
import {
  downloadAndApplyCloudPack,
  fetchCloudPackManifest,
} from '../cloud-packs-service';
import {
  fetchBookPeerHighlights,
  fetchClubOverview,
  fetchCurrentSprint,
  logoutAllMyDevices,
  logoutCurrentDevice,
} from '../club-session-service';
import { flushPendingSyncOnce } from '../pending-sync';
import { SyncEngine } from '../sync-engine';
import { MemorySecretStore } from './helpers';

const SERVER_URL = 'https://club.example.test';
const TOKEN = 'secret-overview-token-123456';
const OTHER_TOKEN = 'secret-overview-token-new-999';
const WEEK_START = '2026-12-21';
const OTHER_WEEK_START = '2026-12-14';
const PACK_ID = 'pack-overview-alpha';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeOverviewPayload(clubName: string, role = 'member') {
  return {
    ok: true,
    clubName,
    weekStart: WEEK_START,
    isFrozen: false,
    serverNowMs: 2_000,
    shanghaiDate: '2026-12-26',
    leaderboard: [
      {
        rank: 1,
        memberId: 'member-1',
        displayName: '书友甲',
        avatarHue: 180,
        role,
        dailyPoints: 10,
        sprintBonusPoints: 0,
        totalPoints: 10,
        studyDayCount: 1,
        latestReading: null,
        pokedTodayByMe: false,
      },
    ],
    feed: [],
    unreadPokes: [],
    unreadPokeCount: 0,
  };
}

async function setupBoundDriverWithOverviewCache() {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  const secrets = new MemorySecretStore();
  await bindClubSession(driver, secrets, {
    serverUrl: SERVER_URL,
    token: TOKEN,
    member: {
      memberId: 'member-1',
      displayName: '书友甲',
      role: 'member',
      avatarHue: 180,
      clubName: '青藤书院',
      expiresAtMs: Date.now() + 86_400_000,
    },
    nowMs: 1_000,
  });
  await saveClubOverviewCache(driver, {
    weekStart: WEEK_START,
    clubName: '青藤书院',
    isFrozen: false,
    serverNowMs: 1_500,
    shanghaiDate: '2026-12-26',
    leaderboard: [{ memberId: 'member-1', displayName: '书友甲', totalPoints: 10 }],
    feed: [],
    unreadPokes: [],
    unreadPokeCount: 0,
    updatedAtMs: 1_500,
  });
  await saveClubOverviewCache(driver, {
    weekStart: OTHER_WEEK_START,
    clubName: '青藤书院',
    isFrozen: true,
    serverNowMs: 1_000,
    shanghaiDate: '2026-12-19',
    leaderboard: [],
    feed: [],
    unreadPokes: [],
    unreadPokeCount: 0,
    updatedAtMs: 1_000,
  });
  await saveClubPeerHighlightsCache(driver, PACK_ID, [
    {
      packId: PACK_ID,
      highlightId: 'hl-1',
      memberId: 'peer-1',
      displayName: '书友乙',
      avatarHue: 240,
      packVersion: 1,
      chapterIndex: 0,
      paragraphIndex: 0,
      chapterContentHash: 'a'.repeat(64),
      quote: '缓存划线',
      userNote: null,
      updatedAtMs: 1_000,
    },
  ]);
  await writeBookActionCheckin(driver, '个人学习打卡', {
    localDate: '2026-12-26',
    nowMs: 1_000,
  });
  return { driver, secrets };
}

async function countCheckins(driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>): Promise<number> {
  const row = await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM action_checkins');
  return row?.n ?? 0;
}

async function expectBothCachesEmpty(driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>) {
  expect(await readClubOverviewCache(driver, WEEK_START)).toBeNull();
  expect(await readClubOverviewCache(driver, OTHER_WEEK_START)).toBeNull();
  expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
}

describe('P1-A：club_overview_cache 鉴权清理与防泄露', () => {
  it('logoutCurrentDevice / logoutAllMyDevices / 401 / 403 / SyncEngine / cloud-packs 均清空 overview 缓存且保留个人账本', async () => {
    const unauthorizedFetch = (async () =>
      jsonResponse(401, { errorCode: 'auth.session_ended', message: '失效' })) as unknown as typeof fetch;

    // 1) clearAllClubOverviewCache
    {
      const { driver } = await setupBoundDriverWithOverviewCache();
      try {
        await clearAllClubOverviewCache(driver);
        expect(await readClubOverviewCache(driver, WEEK_START)).toBeNull();
        expect(await readClubOverviewCache(driver, OTHER_WEEK_START)).toBeNull();
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }

    // 2) logoutCurrentDevice
    {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        await logoutCurrentDevice(driver, secrets, {
          fetchImpl: (async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch,
        });
        expect(await readClubSessionToken(secrets)).toBeNull();
        await expectBothCachesEmpty(driver);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }

    // 3) logoutAllMyDevices: 200 & 401 clear caches; 500 keeps token and cache
    {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        const failed = await logoutAllMyDevices(driver, secrets, {
          fetchImpl: (async () => jsonResponse(500, { message: 'boom' })) as unknown as typeof fetch,
        });
        expect(failed.ok).toBe(false);
        expect(await readClubSessionToken(secrets)).toBe(TOKEN);
        expect(await readClubOverviewCache(driver, WEEK_START)).not.toBeNull();

        await logoutAllMyDevices(driver, secrets, {
          fetchImpl: (async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch,
        });
        expect(await readClubSessionToken(secrets)).toBeNull();
        await expectBothCachesEmpty(driver);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }
    {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        const ended = await logoutAllMyDevices(driver, secrets, { fetchImpl: unauthorizedFetch });
        expect(ended.ok).toBe(false);
        expect(await readClubSessionToken(secrets)).toBeNull();
        await expectBothCachesEmpty(driver);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }

    // 4) fetchClubOverview 401 & 403
    for (const status of [401, 403] as const) {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        const res = await fetchClubOverview(driver, secrets, {
          weekStart: WEEK_START,
          fetchImpl: (async () =>
            jsonResponse(status, { errorCode: status === 401 ? 'auth.session_ended' : 'club.member_removed' })) as unknown as typeof fetch,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.status).toBe(status);
        }
        await expectBothCachesEmpty(driver);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }

    // 5) withAuthedClient (fetchCurrentSprint) 401, SyncEngine 401, cloud-packs 401
    for (const run of [
      async (driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>, secrets: MemorySecretStore) => {
        await fetchCurrentSprint(driver, secrets, { fetchImpl: unauthorizedFetch });
      },
      async (driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>, secrets: MemorySecretStore) => {
        const engine = new SyncEngine({ driver, secretStore: secrets, fetchImpl: unauthorizedFetch });
        const out = await engine.syncNow();
        expect(out.status).toBe('unauthorized');
      },
      async (driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>, secrets: MemorySecretStore) => {
        await fetchCloudPackManifest(driver, secrets, { fetchImpl: unauthorizedFetch });
      },
      async (driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>, secrets: MemorySecretStore) => {
        await downloadAndApplyCloudPack(driver, secrets, PACK_ID, { fetchImpl: unauthorizedFetch });
      },
    ]) {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        await run(driver, secrets);
        expect(await readClubSessionToken(secrets)).toBeNull();
        await expectBothCachesEmpty(driver);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }
  });

  it('无 Token（含 flushPendingSyncOnce 先触发 401 后）调用 fetchClubOverview 直接返回 not_bound 且清缓存', async () => {
    const { driver, secrets } = await setupBoundDriverWithOverviewCache();
    try {
      const flushed = await flushPendingSyncOnce(driver, secrets, {
        fetchImpl: (async () =>
          jsonResponse(401, { errorCode: 'auth.session_ended', message: '失效' })) as unknown as typeof fetch,
      });
      expect(flushed.status).toBe('unauthorized');
      expect(await readClubSessionToken(secrets)).toBeNull();
      await expectBothCachesEmpty(driver);

      // 模拟库里仍残留一份旧概览缓存
      await saveClubOverviewCache(driver, {
        weekStart: WEEK_START,
        clubName: '残留旧院',
        isFrozen: false,
        serverNowMs: 1_500,
        shanghaiDate: '2026-12-26',
        leaderboard: [],
        feed: [],
        unreadPokes: [],
        unreadPokeCount: 0,
      });
      const result = await fetchClubOverview(driver, secrets, {
        weekStart: WEEK_START,
        fetchImpl: (async () => {
          throw new Error('should not fetch without token');
        }) as unknown as typeof fetch,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('not_bound');
        expect(result.errorCode).toBe('auth.not_bound');
      }
      await expectBothCachesEmpty(driver);
      expect(await countCheckins(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('400 / 403 / 404 / 429 严禁回退缓存；仅 network / timeout / 5xx 且仍有 Token 时回退缓存', async () => {
    for (const status of [400, 403, 404, 429] as const) {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        const res = await fetchClubOverview(driver, secrets, {
          weekStart: WEEK_START,
          fetchImpl: (async () => jsonResponse(status, { errorCode: `http.${status}` })) as unknown as typeof fetch,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.kind).toBe('http');
          expect(res.status).toBe(status);
        }
      } finally {
        await driver.close();
      }
    }

    const { driver, secrets } = await setupBoundDriverWithOverviewCache();
    try {
      const net = await fetchClubOverview(driver, secrets, {
        weekStart: WEEK_START,
        fetchImpl: (async () => {
          throw new TypeError('offline');
        }) as unknown as typeof fetch,
      });
      expect(net.ok).toBe(true);
      if (net.ok) {
        expect(net.source).toBe('cache');
      }

      const timeout = await fetchClubOverview(driver, secrets, {
        weekStart: WEEK_START,
        fetchImpl: (async () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }) as unknown as typeof fetch,
      });
      expect(timeout.ok).toBe(true);
      if (timeout.ok) {
        expect(timeout.source).toBe('cache');
      }

      const s503 = await fetchClubOverview(driver, secrets, {
        weekStart: WEEK_START,
        fetchImpl: (async () => jsonResponse(503, { errorCode: 'server.busy' })) as unknown as typeof fetch,
      });
      expect(s503.ok).toBe(true);
      if (s503.ok) {
        expect(s503.source).toBe('cache');
      }
    } finally {
      await driver.close();
    }
  });

  it('在途 fetchClubOverview 晚到且期间已登出或换 Token 时不回写缓存与角色', async () => {
    // 场景 A：登出
    {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        let release!: () => void;
        let started!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const ready = new Promise<void>((resolve) => { started = resolve; });

        const pending = fetchClubOverview(driver, secrets, {
          weekStart: WEEK_START,
          fetchImpl: (async () => {
            started();
            await gate;
            return jsonResponse(200, makeOverviewPayload('迟到旧院', 'admin'));
          }) as unknown as typeof fetch,
        });
        await ready;
        await clearClubSessionToken(secrets);
        await clearAllClubOverviewCache(driver);
        release();

        const res = await pending;
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.kind).toBe('not_bound');
        }
        expect(await readClubOverviewCache(driver, WEEK_START)).toBeNull();
        expect((await readClubMemberProfile(driver))?.role).toBe('member');
      } finally {
        await driver.close();
      }
    }

    // 场景 B：换 Token
    {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        let release!: () => void;
        let started!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const ready = new Promise<void>((resolve) => { started = resolve; });

        const pending = fetchClubOverview(driver, secrets, {
          weekStart: WEEK_START,
          fetchImpl: (async () => {
            started();
            await gate;
            return jsonResponse(200, makeOverviewPayload('旧账号响应', 'admin'));
          }) as unknown as typeof fetch,
        });
        await ready;
        await secrets.setSecret('glint.club.session_token', OTHER_TOKEN);
        release();

        const res = await pending;
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.kind).toBe('not_bound');
        }
        expect((await readClubOverviewCache(driver, WEEK_START))?.clubName).toBe('青藤书院');
        expect((await readClubMemberProfile(driver))?.role).toBe('member');
      } finally {
        await driver.close();
      }
    }
  });

  it('A-01：旧会话迟到 401（fetchClubOverview / fetchCurrentSprint / fetchCloudPackManifest / logoutAllMyDevices）不清除新绑定会话的 Token 与缓存', async () => {
    const scenarios = [
      async (
        driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>,
        secrets: MemorySecretStore,
        fetchImpl: typeof fetch,
      ) => fetchClubOverview(driver, secrets, { weekStart: WEEK_START, fetchImpl }),
      async (
        driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>,
        secrets: MemorySecretStore,
        fetchImpl: typeof fetch,
      ) => fetchCurrentSprint(driver, secrets, { fetchImpl }),
      async (
        driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>,
        secrets: MemorySecretStore,
        fetchImpl: typeof fetch,
      ) => fetchCloudPackManifest(driver, secrets, { fetchImpl }),
      async (
        driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>,
        secrets: MemorySecretStore,
        fetchImpl: typeof fetch,
      ) => logoutAllMyDevices(driver, secrets, { fetchImpl }),
    ];

    for (const run of scenarios) {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        let release!: () => void;
        let started!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const ready = new Promise<void>((resolve) => { started = resolve; });

        const pending = run(driver, secrets, (async () => {
          started();
          await gate;
          return jsonResponse(401, { errorCode: 'auth.session_ended', message: '旧会话失效' });
        }) as unknown as typeof fetch);

        await ready;
        await bindClubSession(driver, secrets, {
          serverUrl: SERVER_URL,
          token: OTHER_TOKEN,
          member: {
            memberId: 'member-1',
            displayName: '书友甲',
            role: 'member',
            avatarHue: 180,
            clubName: '新绑定书院',
            expiresAtMs: Date.now() + 86_400_000,
          },
          nowMs: 2_000,
        });
        await saveClubOverviewCache(driver, {
          weekStart: WEEK_START,
          clubName: '新绑定书院',
          isFrozen: false,
          serverNowMs: 2_000,
          shanghaiDate: '2026-12-26',
          leaderboard: [],
          feed: [],
          unreadPokes: [],
          unreadPokeCount: 0,
          updatedAtMs: 2_000,
        });
        await saveClubPeerHighlightsCache(driver, PACK_ID, [
          {
            packId: PACK_ID,
            highlightId: 'hl-new',
            memberId: 'peer-2',
            displayName: '新书友',
            avatarHue: 120,
            packVersion: 1,
            chapterIndex: 0,
            paragraphIndex: 0,
            chapterContentHash: 'b'.repeat(64),
            quote: '新会话划线',
            userNote: null,
            updatedAtMs: 2_000,
          },
        ]);

        release();
        await pending;

        expect(await readClubSessionToken(secrets)).toBe(OTHER_TOKEN);
        expect((await readClubOverviewCache(driver, WEEK_START))?.clubName).toBe('新绑定书院');
        const peers = await readClubPeerHighlightsCache(driver, PACK_ID);
        expect(peers).toHaveLength(1);
        expect(peers[0]?.highlightId).toBe('hl-new');
      } finally {
        await driver.close();
      }
    }
  });

  it('A-01：旧会话迟到 403（fetchClubOverview / fetchBookPeerHighlights）不清除新绑定会话缓存', async () => {
    const runners = [
      async (
        driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>,
        secrets: MemorySecretStore,
        fetchImpl: typeof fetch,
      ) => fetchClubOverview(driver, secrets, { weekStart: WEEK_START, fetchImpl }),
      async (
        driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>,
        secrets: MemorySecretStore,
        fetchImpl: typeof fetch,
      ) => fetchBookPeerHighlights(driver, secrets, PACK_ID, { fetchImpl }),
    ];

    for (const run of runners) {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        let release!: () => void;
        let started!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const ready = new Promise<void>((resolve) => { started = resolve; });

        const pending = run(driver, secrets, (async () => {
          started();
          await gate;
          return jsonResponse(403, { errorCode: 'club.member_removed', message: '旧会话被移出' });
        }) as unknown as typeof fetch);

        await ready;
        await bindClubSession(driver, secrets, {
          serverUrl: SERVER_URL,
          token: OTHER_TOKEN,
          member: {
            memberId: 'member-1',
            displayName: '书友甲',
            role: 'member',
            avatarHue: 180,
            clubName: '新绑定书院',
            expiresAtMs: Date.now() + 86_400_000,
          },
          nowMs: 2_000,
        });
        await saveClubOverviewCache(driver, {
          weekStart: WEEK_START,
          clubName: '新绑定书院',
          isFrozen: false,
          serverNowMs: 2_000,
          shanghaiDate: '2026-12-26',
          leaderboard: [],
          feed: [],
          unreadPokes: [],
          unreadPokeCount: 0,
          updatedAtMs: 2_000,
        });
        await saveClubPeerHighlightsCache(driver, PACK_ID, [
          {
            packId: PACK_ID,
            highlightId: 'hl-new',
            memberId: 'peer-2',
            displayName: '新书友',
            avatarHue: 120,
            packVersion: 1,
            chapterIndex: 0,
            paragraphIndex: 0,
            chapterContentHash: 'b'.repeat(64),
            quote: '新会话划线',
            userNote: null,
            updatedAtMs: 2_000,
          },
        ]);

        release();
        await pending;

        expect(await readClubSessionToken(secrets)).toBe(OTHER_TOKEN);
        expect((await readClubOverviewCache(driver, WEEK_START))?.clubName).toBe('新绑定书院');
        expect((await readClubPeerHighlightsCache(driver, PACK_ID))).toHaveLength(1);
      } finally {
        await driver.close();
      }
    }
  });

  it('A-04：fetchBookPeerHighlights 无 Token 或 403 同时清空概览与亲友缓存', async () => {
    // 1) 无 Token
    {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        await clearClubSessionToken(secrets);
        const res = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
          fetchImpl: (async () => {
            throw new Error('should not fetch');
          }) as unknown as typeof fetch,
        });
        expect(res.ok).toBe(false);
        await expectBothCachesEmpty(driver);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }

    // 2) 当前会话 403
    {
      const { driver, secrets } = await setupBoundDriverWithOverviewCache();
      try {
        const res = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
          fetchImpl: (async () =>
            jsonResponse(403, { errorCode: 'club.member_removed', message: '无权限' })) as unknown as typeof fetch,
        });
        expect(res.ok).toBe(false);
        expect(await readClubSessionToken(secrets)).toBe(TOKEN);
        await expectBothCachesEmpty(driver);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }
  });
});
