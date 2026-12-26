/**
 * P1-04 回归测试：书院鉴权失效（401 / 403 / 未绑定 / 退出书院）禁止回退并清理亲友划线缓存。
 */
import { describe, expect, it } from 'vitest';

import { writeBookActionCheckin } from '../../db/checkin-store';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import {
  bindClubSession,
  clearClubSessionToken,
  readClubSessionToken,
} from '../club-config-store';
import {
  clearAllClubPeerHighlightsCache,
  readClubPeerHighlightsCache,
  saveClubPeerHighlightsCache,
} from '../club-cache';
import {
  fetchCloudPackManifest,
  downloadAndApplyCloudPack,
} from '../cloud-packs-service';
import {
  fetchBookPeerHighlights,
  fetchClubOverview,
  logoutCurrentDevice,
} from '../club-session-service';
import { SyncEngine } from '../sync-engine';
import { MemorySecretStore } from './helpers';

const SERVER_URL = 'https://club.example.test';
const PACK_ID = 'pack-alpha';
const OTHER_PACK_ID = 'pack-beta';
const TOKEN = 'secret-session-token-123456';

async function setupBoundDriverWithCache() {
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
      quote: '旧缓存金句',
      userNote: '旧缓存批注',
      updatedAtMs: 1_000,
    },
  ]);
  await saveClubPeerHighlightsCache(driver, OTHER_PACK_ID, [
    {
      packId: OTHER_PACK_ID,
      highlightId: 'hl-2',
      memberId: 'peer-2',
      displayName: '书友丙',
      avatarHue: 120,
      packVersion: 1,
      chapterIndex: 0,
      paragraphIndex: 1,
      chapterContentHash: 'b'.repeat(64),
      quote: '另一本书缓存金句',
      userNote: null,
      updatedAtMs: 1_000,
    },
  ]);
  // 写入一条个人学习账本记录，验证任何鉴权失效/清缓存动作都不会触碰个人表。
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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('P1-04：亲友划线缓存鉴权失效保护与清理', () => {
  it('① 有效会话 + 断网 / 超时 / 5xx 允许回退缓存并返回 source: cache', async () => {
    const { driver, secrets } = await setupBoundDriverWithCache();
    try {
      const offline = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
        fetchImpl: (async () => {
          throw new TypeError('offline');
        }) as unknown as typeof fetch,
      });
      expect(offline.ok).toBe(true);
      if (offline.ok) {
        expect(offline.data.source).toBe('cache');
        expect(offline.data.highlights).toHaveLength(1);
        expect(offline.data.highlights[0]?.quote).toBe('旧缓存金句');
      }

      const timeout = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
        fetchImpl: (async () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }) as unknown as typeof fetch,
      });
      expect(timeout.ok).toBe(true);
      if (timeout.ok) {
        expect(timeout.data.source).toBe('cache');
        expect(timeout.data.highlights).toHaveLength(1);
      }

      const serverError = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
        fetchImpl: (async () => jsonResponse(503, { errorCode: 'server.busy', message: '服务繁忙' })) as unknown as typeof fetch,
      });
      expect(serverError.ok).toBe(true);
      if (serverError.ok) {
        expect(serverError.data.source).toBe('cache');
        expect(serverError.data.highlights).toHaveLength(1);
      }
      expect(await readClubSessionToken(secrets)).toBe(TOKEN);
    } finally {
      await driver.close();
    }
  });

  it('② 401 unauthorized：清 Token + 全量清缓存 + 返回失败（绝不回退缓存、不动个人账本）', async () => {
    const { driver, secrets } = await setupBoundDriverWithCache();
    try {
      const result = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
        fetchImpl: (async () =>
          jsonResponse(401, { errorCode: 'auth.session_ended', message: '会话失效' })) as unknown as typeof fetch,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('unauthorized');
        expect(result.status).toBe(401);
      }
      expect(await readClubSessionToken(secrets)).toBeNull();
      expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
      expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
      expect(await countCheckins(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('③ 403 forbidden：全量清缓存 + 返回失败（绝不回退缓存、不动个人账本）', async () => {
    const { driver, secrets } = await setupBoundDriverWithCache();
    try {
      const result = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
        fetchImpl: (async () =>
          jsonResponse(403, { errorCode: 'club.member_removed', message: '已移出书院' })) as unknown as typeof fetch,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('http');
        expect(result.status).toBe(403);
      }
      expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
      expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
      expect(await countCheckins(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('④ 未绑定（无 Token）但库里残留旧缓存：清残留缓存并返回 not_bound（绝不回退缓存、不动个人账本）', async () => {
    const { driver, secrets } = await setupBoundDriverWithCache();
    try {
      await clearClubSessionToken(secrets);
      const result = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
        fetchImpl: (async () => {
          throw new Error('should not call fetch when unbound');
        }) as unknown as typeof fetch,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('not_bound');
        expect(result.errorCode).toBe('auth.not_bound');
      }
      expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
      expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
      expect(await countCheckins(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('迟到响应防回写：请求在飞期间登出后返回 200，绝不写回缓存且返回 not_bound', async () => {
    const { driver, secrets } = await setupBoundDriverWithCache();
    try {
      let releaseResponse!: () => void;
      const responseGate = new Promise<void>((resolve) => {
        releaseResponse = resolve;
      });
      let notifyRequestStarted!: () => void;
      const requestStarted = new Promise<void>((resolve) => {
        notifyRequestStarted = resolve;
      });

      const pendingFetch = fetchBookPeerHighlights(driver, secrets, PACK_ID, {
        fetchImpl: (async () => {
          notifyRequestStarted();
          await responseGate;
          return jsonResponse(200, {
            ok: true,
            packId: PACK_ID,
            highlights: [
              {
                highlightId: 'hl-late',
                memberId: 'peer-9',
                displayName: '书友戊',
                avatarHue: 90,
                packId: PACK_ID,
                packVersion: 1,
                chapterIndex: 0,
                paragraphIndex: 0,
                chapterContentHash: 'd'.repeat(64),
                quote: '迟到响应金句',
                userNote: '不应落库',
                updatedAtMs: 9_999,
              },
            ],
          });
        }) as unknown as typeof fetch,
      });

      await requestStarted;
      await logoutCurrentDevice(driver, secrets, {
        fetchImpl: (async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch,
      });
      expect(await readClubSessionToken(secrets)).toBeNull();
      expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);

      releaseResponse();
      const result = await pendingFetch;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('not_bound');
        expect(result.errorCode).toBe('auth.not_bound');
      }
      expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
      expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
      expect(await countCheckins(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('SyncEngine 与 cloud-packs-service 遇 401 时同时清 Token 并清空全量亲友划线缓存', async () => {
    const unauthorizedFetch = (async () =>
      jsonResponse(401, { errorCode: 'auth.session_ended', message: '会话失效' })) as unknown as typeof fetch;

    // 1) SyncEngine 401
    {
      const { driver, secrets } = await setupBoundDriverWithCache();
      try {
        const engine = new SyncEngine({
          driver,
          secretStore: secrets,
          fetchImpl: unauthorizedFetch,
        });
        const syncResult = await engine.syncNow();
        expect(syncResult.status).toBe('unauthorized');
        expect(await readClubSessionToken(secrets)).toBeNull();
        expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
        expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }

    // 2) fetchCloudPackManifest 401
    {
      const { driver, secrets } = await setupBoundDriverWithCache();
      try {
        const manifestResult = await fetchCloudPackManifest(driver, secrets, {
          fetchImpl: unauthorizedFetch,
        });
        expect(manifestResult.ok).toBe(false);
        if (!manifestResult.ok) {
          expect(manifestResult.kind).toBe('unauthorized');
        }
        expect(await readClubSessionToken(secrets)).toBeNull();
        expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
        expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }

    // 3) downloadAndApplyCloudPack 401
    {
      const { driver, secrets } = await setupBoundDriverWithCache();
      try {
        const downloadResult = await downloadAndApplyCloudPack(driver, secrets, PACK_ID, {
          fetchImpl: unauthorizedFetch,
        });
        expect(downloadResult.ok).toBe(false);
        if (!downloadResult.ok) {
          expect(downloadResult.kind).toBe('unauthorized');
        }
        expect(await readClubSessionToken(secrets)).toBeNull();
        expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
        expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
        expect(await countCheckins(driver)).toBe(1);
      } finally {
        await driver.close();
      }
    }
  });

  it('其他 4xx（如 404）直接返回失败，不回退缓存', async () => {
    const { driver, secrets } = await setupBoundDriverWithCache();
    try {
      const result = await fetchBookPeerHighlights(driver, secrets, PACK_ID, {
        fetchImpl: (async () =>
          jsonResponse(404, { errorCode: 'pack.not_found', message: '未找到书包' })) as unknown as typeof fetch,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('http');
        expect(result.status).toBe(404);
      }
    } finally {
      await driver.close();
    }
  });

  it('其他鉴权接口收到 401 时同样清 Token 并清空亲友划线缓存', async () => {
    const { driver, secrets } = await setupBoundDriverWithCache();
    try {
      const result = await fetchClubOverview(driver, secrets, {
        fetchImpl: (async () =>
          jsonResponse(401, { errorCode: 'auth.session_ended', message: '失效' })) as unknown as typeof fetch,
      });
      expect(result.ok).toBe(false);
      expect(await readClubSessionToken(secrets)).toBeNull();
      expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
      expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
      expect(await countCheckins(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('退出当前设备与 clearAllClubPeerHighlightsCache 均清空全量亲友缓存且保留个人账本', async () => {
    const { driver, secrets } = await setupBoundDriverWithCache();
    try {
      await logoutCurrentDevice(driver, secrets, {
        fetchImpl: (async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch,
      });
      expect(await readClubSessionToken(secrets)).toBeNull();
      expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
      expect(await readClubPeerHighlightsCache(driver, OTHER_PACK_ID)).toEqual([]);
      expect(await countCheckins(driver)).toBe(1);

      await saveClubPeerHighlightsCache(driver, PACK_ID, [
        {
          packId: PACK_ID,
          highlightId: 'hl-3',
          memberId: 'peer-3',
          displayName: '书友丁',
          avatarHue: 60,
          packVersion: 1,
          chapterIndex: 0,
          paragraphIndex: 0,
          chapterContentHash: 'c'.repeat(64),
          quote: '临时缓存',
          userNote: null,
          updatedAtMs: 2_000,
        },
      ]);
      await clearAllClubPeerHighlightsCache(driver);
      expect(await readClubPeerHighlightsCache(driver, PACK_ID)).toEqual([]);
      expect(await countCheckins(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });
});
