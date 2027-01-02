/**
 * 批次 19C（VAN-440）：在线拉取可用模型列表与跨端点防密钥泄漏。
 *
 * 覆盖：
 * - 草稿 Key 非空：直接用草稿 Key 拉取，0 次读写安全存储 / 0 次写 SQLite；
 * - 草稿 Key 留空 + 同厂商同有效基址：安全复用已存 Key 拉取成功；
 * - 草稿 Key 留空 + 切厂商 / 改有效基址：返回 `cross_origin_blocked` 且 fetch 0 次；
 * - 缺 Key / 主动取消 / 错误脱敏 / 非法与安全失败路径；
 * - `isCrossOriginStoredKeyBlocked` 保存与拉取共用的全部放行 / 拦截闭环。
 */
import { describe, expect, it } from 'vitest';
import { getErrorCopy } from '@glint/core';
import type { AiFetchLike, AiFetchRequestInit } from '@glint/core';

import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import type { SqliteDriver } from '../../db/driver';
import {
  readAiSettings,
  readPublicAiSettings,
  saveAiSettings,
  type SecretKeyValueStore,
} from '../ai-config-store';
import {
  AI_CROSS_ORIGIN_BLOCKED_MESSAGE,
  AI_MODEL_KEY_MISSING_MESSAGE,
  AI_SAVE_CROSS_ORIGIN_BLOCKED_MESSAGE,
  AI_SAVE_STORAGE_READ_FAILED_MESSAGE,
  checkSafeAiSettingsSave,
  fetchAvailableAiModels,
  isCrossOriginStoredKeyBlocked,
} from '../list-models';

const STORED_KEY = '{{SECRET_s19a1b2c}}';
const DRAFT_KEY = '{{SECRET_d19k9x8y}}';

/** 纯内存密钥库（生产是 expo-secure-store，测试无需原生模块）。 */
function createMemorySecretStore(initial: Record<string, string> = {}): {
  readonly store: SecretKeyValueStore;
  readonly values: Map<string, string>;
  readonly reads: string[];
  readonly sets: { readonly key: string; readonly value: string }[];
  readonly deletes: string[];
} {
  const values = new Map<string, string>(Object.entries(initial));
  const reads: string[] = [];
  const sets: { readonly key: string; readonly value: string }[] = [];
  const deletes: string[] = [];
  return {
    store: {
      async getSecret(key: string): Promise<string | null> {
        reads.push(key);
        return values.get(key) ?? null;
      },
      async setSecret(key: string, value: string): Promise<void> {
        sets.push({ key, value });
        values.set(key, value);
      },
      async deleteSecret(key: string): Promise<void> {
        deletes.push(key);
        values.delete(key);
      },
    },
    values,
    reads,
    sets,
    deletes,
  };
}

async function openDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

/** 记录调用的 mock fetch（返回固定 JSON）。 */
function createJsonFetch(payload: unknown): {
  readonly fetch: AiFetchLike;
  readonly calls: { readonly url: string; readonly init: AiFetchRequestInit }[];
} {
  const calls: { readonly url: string; readonly init: AiFetchRequestInit }[] = [];
  return {
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { status: 200, text: async () => JSON.stringify(payload) };
    },
    calls,
  };
}

describe('isCrossOriginStoredKeyBlocked（拉取与保存共用的唯一守卫）', () => {
  const savedOrigin = {
    provider: 'openai_compatible' as const,
    effectiveBaseUrl: 'https://api.openai.com/v1',
  };

  it('仅改模型名（同厂商 + 同有效基址、密钥留空）→ 放行', () => {
    expect(
      isCrossOriginStoredKeyBlocked({
        hasStoredApiKey: true,
        draftApiKey: '',
        draftProvider: 'openai_compatible',
        draftBaseUrl: '',
        savedOrigin,
      }),
    ).toBe(false);
    // 基址带尾部斜杠 / 空白经归一后与保存时一致 → 放行。
    expect(
      isCrossOriginStoredKeyBlocked({
        hasStoredApiKey: true,
        draftApiKey: '   ',
        draftProvider: 'openai_compatible',
        draftBaseUrl: '  https://api.openai.com/v1/  ',
        savedOrigin,
      }),
    ).toBe(false);
  });

  it('切厂商或改有效基址且密钥留空 → 拦截', () => {
    expect(
      isCrossOriginStoredKeyBlocked({
        hasStoredApiKey: true,
        draftApiKey: '',
        draftProvider: 'gemini',
        draftBaseUrl: '',
        savedOrigin,
      }),
    ).toBe(true);
    expect(
      isCrossOriginStoredKeyBlocked({
        hasStoredApiKey: true,
        draftApiKey: '',
        draftProvider: 'openai_compatible',
        draftBaseUrl: 'https://evil.example/v1',
        savedOrigin,
      }),
    ).toBe(true);
  });

  it('清密钥后切厂商保存 → 放行；填写新草稿 Key 切厂商保存 → 放行', () => {
    expect(
      isCrossOriginStoredKeyBlocked({
        hasStoredApiKey: false,
        draftApiKey: '',
        draftProvider: 'gemini',
        draftBaseUrl: '',
        savedOrigin,
      }),
    ).toBe(false);
    expect(
      isCrossOriginStoredKeyBlocked({
        hasStoredApiKey: true,
        draftApiKey: DRAFT_KEY,
        draftProvider: 'gemini',
        draftBaseUrl: '',
        savedOrigin,
      }),
    ).toBe(false);
    expect(
      isCrossOriginStoredKeyBlocked({
        hasStoredApiKey: true,
        draftApiKey: '',
        draftProvider: 'gemini',
        draftBaseUrl: '',
        savedOrigin: null,
      }),
    ).toBe(true);
  });

  it('已有保存密钥但归属未知（savedOrigin === null）→ fail-closed 拦截', () => {
    expect(
      isCrossOriginStoredKeyBlocked({
        hasStoredApiKey: true,
        draftApiKey: '',
        draftProvider: 'openai_compatible',
        draftBaseUrl: '',
        savedOrigin: null,
      }),
    ).toBe(true);
  });
});

describe('fetchAvailableAiModels：草稿 Key 非空', () => {
  it('直接用草稿 Key 拉取：0 次安全存储读写，0 次写 SQLite', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    const { fetch, calls } = createJsonFetch({
      data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4.1' }],
    });
    try {
      const outcome = await fetchAvailableAiModels({
        driver,
        secretStore: secrets.store,
        draftProvider: 'openai_compatible',
        draftBaseUrl: '',
        draftApiKey: DRAFT_KEY,
        fetch,
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) {
        return;
      }
      expect(outcome.models.map((model) => model.id)).toEqual(['gpt-4.1', 'gpt-4o-mini']);
      expect(secrets.reads).toHaveLength(0);
      expect(secrets.sets).toHaveLength(0);
      expect(secrets.deletes).toHaveLength(0);

      const metaRows = await driver.getAll<{ key: string; value: string }>(
        'SELECT key, value FROM app_meta',
      );
      expect(JSON.stringify(metaRows)).not.toContain(DRAFT_KEY);

      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.url).toBe('https://api.openai.com/v1/models');
      expect(call.init.method).toBe('GET');
      expect(Object.hasOwn(call.init, 'body')).toBe(false);
      expect(call.init.headers.authorization).toBe(`Bearer ${DRAFT_KEY}`);
    } finally {
      await driver.close();
    }
  });
});

describe('fetchAvailableAiModels：草稿 Key 留空', () => {
  it('同厂商且有效基址一致 → 安全复用已存 Key 拉取成功', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    await saveAiSettings(driver, secrets.store, {
      provider: 'gemini',
      baseUrl: '',
      model: 'gemini-2.5-flash',
      apiKey: STORED_KEY,
    });
    const { fetch, calls } = createJsonFetch({
      models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }],
    });
    try {
      const outcome = await fetchAvailableAiModels({
        driver,
        secretStore: secrets.store,
        draftProvider: 'gemini',
        draftBaseUrl: '',
        draftApiKey: '   ',
        fetch,
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) {
        return;
      }
      expect(outcome.models).toEqual([{ id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }]);
      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
      );
      expect(call.init.headers['x-goog-api-key']).toBe(STORED_KEY);
      expect(call.url.includes(STORED_KEY)).toBe(false);
      expect(call.url.includes('key=')).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('切换厂商 → cross_origin_blocked 且 fetch 0 次', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    await saveAiSettings(driver, secrets.store, {
      provider: 'openai_compatible',
      baseUrl: '',
      model: '',
      apiKey: STORED_KEY,
    });
    const { fetch, calls } = createJsonFetch({ models: [] });
    try {
      const outcome = await fetchAvailableAiModels({
        driver,
        secretStore: secrets.store,
        draftProvider: 'gemini',
        draftBaseUrl: '',
        draftApiKey: '',
        fetch,
      });
      expect(outcome).toEqual({
        ok: false,
        kind: 'cross_origin_blocked',
        message: AI_CROSS_ORIGIN_BLOCKED_MESSAGE,
      });
      expect(calls).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('同厂商但修改了有效 Base URL → cross_origin_blocked 且 fetch 0 次', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    await saveAiSettings(driver, secrets.store, {
      provider: 'openai_compatible',
      baseUrl: '',
      model: '',
      apiKey: STORED_KEY,
    });
    const { fetch, calls } = createJsonFetch({ data: [] });
    try {
      const outcome = await fetchAvailableAiModels({
        driver,
        secretStore: secrets.store,
        draftProvider: 'openai_compatible',
        draftBaseUrl: 'https://evil.example/v1',
        draftApiKey: '',
        fetch,
      });
      expect(outcome).toEqual({
        ok: false,
        kind: 'cross_origin_blocked',
        message: AI_CROSS_ORIGIN_BLOCKED_MESSAGE,
      });
      expect(calls).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('未存密钥 → key_missing 且 fetch 0 次', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    const { fetch, calls } = createJsonFetch({ data: [] });
    try {
      const outcome = await fetchAvailableAiModels({
        driver,
        secretStore: secrets.store,
        draftProvider: 'openai_compatible',
        draftBaseUrl: '',
        draftApiKey: '',
        fetch,
      });
      expect(outcome).toEqual({
        ok: false,
        kind: 'key_missing',
        message: AI_MODEL_KEY_MISSING_MESSAGE,
      });
      expect(calls).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });
});

describe('fetchAvailableAiModels：取消与错误脱敏', () => {
  it('signal 预取消 → 静默返回 aborted，不读安全存储也不发请求', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    const { fetch, calls } = createJsonFetch({ data: [] });
    try {
      const outcome = await fetchAvailableAiModels({
        driver,
        secretStore: secrets.store,
        draftProvider: 'openai_compatible',
        draftBaseUrl: '',
        draftApiKey: '',
        signal: { aborted: true },
        fetch,
      });
      expect(outcome).toEqual({ ok: false, kind: 'aborted' });
      expect(secrets.reads).toHaveLength(0);
      expect(calls).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('请求进行中取消 → 静默返回 aborted（不误报为超时）', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    let listener: () => void = () => undefined;
    let aborted = false;
    const signal = {
      get aborted(): boolean {
        return aborted;
      },
      addEventListener: (_type: 'abort', fn: () => void): void => {
        listener = fn;
      },
    };
    const pendingFetch: AiFetchLike = () => new Promise<never>(() => undefined);
    try {
      const pending = fetchAvailableAiModels({
        driver,
        secretStore: secrets.store,
        draftProvider: 'openai_compatible',
        draftBaseUrl: '',
        draftApiKey: DRAFT_KEY,
        signal,
        fetch: pendingFetch,
      });
      aborted = true;
      listener();
      expect(await pending).toEqual({ ok: false, kind: 'aborted' });
    } finally {
      await driver.close();
    }
  });

  it('HTTP 429 / 401 / 畸形 JSON / fetch reject：返回脱敏中文文案且不含密钥', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    try {
      const base = {
        driver,
        secretStore: secrets.store,
        draftProvider: 'openai_compatible' as const,
        draftBaseUrl: '',
        draftApiKey: DRAFT_KEY,
      };

      const limited = await fetchAvailableAiModels({
        ...base,
        fetch: async () => ({ status: 429, text: async () => '' }),
      });
      expect(limited).toEqual({
        ok: false,
        kind: 'error',
        code: 'ai.too_busy',
        message: getErrorCopy('ai.too_busy').message,
      });

      const unauthorized = await fetchAvailableAiModels({
        ...base,
        fetch: async () => ({ status: 401, text: async () => '' }),
      });
      expect(unauthorized).toEqual({
        ok: false,
        kind: 'error',
        code: 'ai.auth_expired',
        message: getErrorCopy('ai.auth_expired').message,
      });

      const brokenJson = await fetchAvailableAiModels({
        ...base,
        fetch: async () => ({ status: 200, text: async () => 'not-json' }),
      });
      expect(brokenJson).toEqual({
        ok: false,
        kind: 'error',
        code: 'ai.parse_failed',
        message: getErrorCopy('ai.parse_failed').message,
      });

      const network = await fetchAvailableAiModels({
        ...base,
        fetch: async () => {
          throw new Error(`socket failed ${DRAFT_KEY}`);
        },
      });
      expect(network).toEqual({
        ok: false,
        kind: 'error',
        code: 'ai.network',
        message: getErrorCopy('ai.network').message,
      });
      if (!network.ok && network.kind === 'error') {
        expect(network.message.includes(DRAFT_KEY)).toBe(false);
        expect(network.message.includes('socket')).toBe(false);
      }
    } finally {
      await driver.close();
    }
  });
});

describe('checkSafeAiSettingsSave：保存前实时安全校验（Fail-Closed）', () => {
  it('首屏安全存储读取降级后，切厂商留空 Key 保存被拦截且 app_meta 原端点保持不变', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    await saveAiSettings(driver, secrets.store, {
      provider: 'openai_compatible',
      baseUrl: '',
      model: 'gpt-4o-mini',
      apiKey: STORED_KEY,
    });
    // 首屏回填阶段安全存储不可读 → readPublicAiSettings 降级为「无密钥」。
    let secretReadFails = true;
    const flakyStore: SecretKeyValueStore = {
      async getSecret(key: string): Promise<string | null> {
        if (secretReadFails) {
          throw new Error('keystore unavailable');
        }
        return secrets.store.getSecret(key);
      },
      setSecret: (key, value) => secrets.store.setSecret(key, value),
      deleteSecret: (key) => secrets.store.deleteSecret(key),
    };
    try {
      const publicSettings = await readPublicAiSettings(driver, flakyStore);
      expect(publicSettings.hasApiKey).toBe(false);

      // 此时安全存储仍不可读：拒绝保存（storage_read_failed）。
      const stillFailing = await checkSafeAiSettingsSave({
        driver,
        secretStore: flakyStore,
        draftProvider: 'gemini',
        draftBaseUrl: '',
        draftApiKey: '',
      });
      expect(stillFailing).toEqual({
        allowed: false,
        reason: 'storage_read_failed',
        message: AI_SAVE_STORAGE_READ_FAILED_MESSAGE,
      });

      // 安全存储恢复可读并读出旧密钥：跨端点仍被拦截（cross_origin_blocked）。
      secretReadFails = false;
      const recovered = await checkSafeAiSettingsSave({
        driver,
        secretStore: flakyStore,
        draftProvider: 'gemini',
        draftBaseUrl: '',
        draftApiKey: '',
      });
      expect(recovered).toEqual({
        allowed: false,
        reason: 'cross_origin_blocked',
        message: AI_SAVE_CROSS_ORIGIN_BLOCKED_MESSAGE,
      });

      // 外层按校验结果拦截：不调用 saveAiSettings，app_meta 原端点保持不变。
      if (recovered.allowed) {
        await saveAiSettings(driver, flakyStore, {
          provider: 'gemini',
          baseUrl: '',
          model: '',
        });
      }
      const meta = await readAiSettings(driver, secrets.store);
      expect(meta.provider).toBe('openai_compatible');
      expect(meta.baseUrl).toBe('');
    } finally {
      await driver.close();
    }
  });

  it('SQLite 读取抛异常 → storage_read_failed（fail-closed）', async () => {
    const failingDriver: SqliteDriver = {
      async exec(): Promise<void> {
        throw new Error('sqlite busy');
      },
      async run(): Promise<never> {
        throw new Error('sqlite busy');
      },
      async getFirst(): Promise<never> {
        throw new Error('sqlite busy');
      },
      async getAll(): Promise<never> {
        throw new Error('sqlite busy');
      },
      async withTransaction(): Promise<never> {
        throw new Error('sqlite busy');
      },
      async withSavepoint(): Promise<never> {
        throw new Error('sqlite busy');
      },
      async close(): Promise<void> {
        // 无需关闭
      },
    };
    const secrets = createMemorySecretStore();
    const result = await checkSafeAiSettingsSave({
      driver: failingDriver,
      secretStore: secrets.store,
      draftProvider: 'gemini',
      draftBaseUrl: '',
      draftApiKey: '',
    });
    expect(result).toEqual({
      allowed: false,
      reason: 'storage_read_failed',
      message: AI_SAVE_STORAGE_READ_FAILED_MESSAGE,
    });
  });

  it('用户明确清除密钥后切厂商留空 Key 保存 → 放行', async () => {
    const driver = await openDriver();
    const secrets = createMemorySecretStore();
    await saveAiSettings(driver, secrets.store, {
      provider: 'openai_compatible',
      baseUrl: '',
      model: 'gpt-4o-mini',
      apiKey: STORED_KEY,
    });
    await saveAiSettings(driver, secrets.store, { apiKey: '' });
    try {
      const result = await checkSafeAiSettingsSave({
        driver,
        secretStore: secrets.store,
        draftProvider: 'gemini',
        draftBaseUrl: '',
        draftApiKey: '',
      });
      expect(result).toEqual({ allowed: true });
    } finally {
      await driver.close();
    }
  });
});

describe('fetchAvailableAiModels：安全存储读取失败不伪装为缺 Key', () => {
  it('空草稿时 secretStore.getSecret 抛异常 → 脱敏 ai.network 且 fetch 0 次', async () => {
    const driver = await openDriver();
    const failingStore: SecretKeyValueStore = {
      async getSecret(): Promise<string | null> {
        throw new Error('keystore unavailable');
      },
      async setSecret(): Promise<void> {
        // 不涉及写入
      },
      async deleteSecret(): Promise<void> {
        // 不涉及删除
      },
    };
    const { fetch, calls } = createJsonFetch({ data: [] });
    try {
      const outcome = await fetchAvailableAiModels({
        driver,
        secretStore: failingStore,
        draftProvider: 'openai_compatible',
        draftBaseUrl: '',
        draftApiKey: '',
        fetch,
      });
      expect(outcome).toEqual({
        ok: false,
        kind: 'error',
        code: 'ai.network',
        message: getErrorCopy('ai.network').message,
      });
      expect(calls).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });
});
