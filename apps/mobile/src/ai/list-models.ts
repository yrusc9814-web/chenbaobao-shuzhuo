/**
 * 在线拉取可用模型列表（VAN-440 / 批次 19C）。
 *
 * 两重防跨端点密钥泄漏铁律：
 * 1. 草稿 Key 非空：只在内存里用草稿 Key 发请求，0 次读写安全存储 / 不落库；
 * 2. 草稿 Key 留空：只允许在「已存配置与该草稿完全同源（同厂商且有效基址一致）」
 *    时复用已存密钥；切换厂商或修改有效基址一律在发请求前拦截（fetch 0 次）。
 *
 * `isCrossOriginStoredKeyBlocked` 是拉取与设置页保存双入口共用的唯一真源。
 *
 * 平台红线：本文件平台无关（不 import 任何原生模块），可注入内存 Key 存储
 * 在 Node Vitest 下用真实 `node:sqlite` 完整覆盖。
 */
import { AI_PROVIDERS, AiClientError, getErrorCopy, listAiModels } from '@glint/core';
import type {
  AiAbortSignal,
  AiErrorCode,
  AiFetchLike,
  AiModelDescriptor,
  AiProvider,
} from '@glint/core';

import type { SqliteDriver } from '../db/driver';
import {
  AI_API_KEY_SECRET,
  AI_META_KEYS,
  DEFAULT_AI_PROVIDER,
  resolveEffectiveBaseUrl,
} from './ai-config-store';
import type { SecretKeyValueStore } from './ai-config-store';

/** 已保存密钥的归属（厂商 + 归一后的有效基址）。 */
export interface SavedAiOrigin {
  readonly provider: AiProvider;
  /** 已通过 resolveEffectiveBaseUrl 归一后的有效基址。 */
  readonly effectiveBaseUrl: string;
}

/** 跨端点拦截提示（拉取模型与保存配置共用同一口径）。 */
export const AI_CROSS_ORIGIN_BLOCKED_MESSAGE =
  '切换服务商或地址后，请先填写新的 API Key 再获取模型';

/** 保存配置时的跨端点拦截提示。 */
export const AI_SAVE_CROSS_ORIGIN_BLOCKED_MESSAGE =
  '切换服务商或地址后，请填写新的 API Key（或先清除旧密钥）';

/** 保存前安全存储 / 元数据读取失败时的拦截提示。 */
export const AI_SAVE_STORAGE_READ_FAILED_MESSAGE =
  '安全存储暂时无法读取，为保护已有密钥已暂停保存，请稍后再试';

/** 缺 Key 提示。 */
export const AI_MODEL_KEY_MISSING_MESSAGE = '请先填写 API Key 再获取模型';

/**
 * 是否阻止复用「已存密钥」去访问另一个端点（纯守卫，拉取与保存共用）。
 *
 * 只在以下情况返回 `true`：已有保存的密钥、本次草稿没有填写新 Key、
 * 且草稿与保存归属的厂商或有效基址不一致，或归属完全未知（`savedOrigin === null`，
 * fail-closed 绝不因元数据缺失而放行）。仅改模型名、清空密钥、
 * 或填写了新草稿 Key 时一律放行。
 */
export function isCrossOriginStoredKeyBlocked(input: {
  readonly hasStoredApiKey: boolean;
  readonly draftApiKey: string;
  readonly draftProvider: AiProvider;
  readonly draftBaseUrl: string;
  readonly savedOrigin: SavedAiOrigin | null;
}): boolean {
  if (!input.hasStoredApiKey) {
    return false;
  }
  if (input.draftApiKey.trim().length > 0) {
    return false;
  }
  if (input.savedOrigin === null) {
    return true;
  }
  const draftEffectiveBaseUrl = resolveEffectiveBaseUrl({
    provider: input.draftProvider,
    baseUrl: input.draftBaseUrl,
  });
  return (
    input.draftProvider !== input.savedOrigin.provider ||
    draftEffectiveBaseUrl !== input.savedOrigin.effectiveBaseUrl
  );
}

/** 判断已存 provider 元数据是否合法（与 ai-config-store 口径一致）。 */
function isAiProvider(value: string): value is AiProvider {
  return (AI_PROVIDERS as readonly string[]).includes(value);
}

/**
 * 严格直读已保存的 AI 端点归属（不吞 SQLite 异常）。
 *
 * 与 `ai-config-store` 的读取口径一致：非法 provider 回落默认、`baseUrl` 空串回落默认网址；
 * SQLite 读失败原样向上抛，由调用方决定 fail-closed 拦截。
 */
async function readStoredOriginStrict(driver: SqliteDriver): Promise<SavedAiOrigin> {
  const rows = await driver.getAll<{ key: string; value: string }>(
    'SELECT key, value FROM app_meta WHERE key IN (?, ?)',
    [AI_META_KEYS.provider, AI_META_KEYS.baseUrl],
  );
  let provider: AiProvider = DEFAULT_AI_PROVIDER;
  let baseUrl = '';
  for (const row of rows) {
    if (row.key === AI_META_KEYS.provider) {
      provider = isAiProvider(row.value) ? row.value : DEFAULT_AI_PROVIDER;
    } else if (row.key === AI_META_KEYS.baseUrl) {
      baseUrl = row.value;
    }
  }
  return { provider, effectiveBaseUrl: resolveEffectiveBaseUrl({ provider, baseUrl }) };
}

/** 保存前安全校验结果（判别联合）。 */
export type SafeAiSaveCheckResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: 'cross_origin_blocked' | 'storage_read_failed';
      readonly message: string;
    };

/**
 * 保存配置前的实时安全校验（Fail-Closed）。
 *
 * - 草稿填写了新 Key：直接放行（用户明确录入新密钥覆盖安全存储）；
 * - 草稿 Key 留空：实时读取已存端点归属与安全存储里的密钥（任一抛错 → 拒绝保存，
 *   绝不把读取失败当成「无密钥」放行）；确认安全存储无密钥 → 放行；
 *   存在非空已存密钥则复用 `isCrossOriginStoredKeyBlocked` 判定，跨端点 / 归属未知一律拦截。
 */
export async function checkSafeAiSettingsSave(options: {
  readonly driver: SqliteDriver;
  readonly secretStore: SecretKeyValueStore;
  readonly draftProvider: AiProvider;
  readonly draftBaseUrl: string;
  readonly draftApiKey: string;
}): Promise<SafeAiSaveCheckResult> {
  if (options.draftApiKey.trim().length > 0) {
    return { allowed: true };
  }
  let savedOrigin: SavedAiOrigin;
  let secret: string | null;
  try {
    savedOrigin = await readStoredOriginStrict(options.driver);
    secret = await options.secretStore.getSecret(AI_API_KEY_SECRET);
  } catch {
    return {
      allowed: false,
      reason: 'storage_read_failed',
      message: AI_SAVE_STORAGE_READ_FAILED_MESSAGE,
    };
  }
  if (secret === null || secret.trim().length === 0) {
    return { allowed: true };
  }
  const blocked = isCrossOriginStoredKeyBlocked({
    hasStoredApiKey: true,
    draftApiKey: '',
    draftProvider: options.draftProvider,
    draftBaseUrl: options.draftBaseUrl,
    savedOrigin,
  });
  if (blocked) {
    return {
      allowed: false,
      reason: 'cross_origin_blocked',
      message: AI_SAVE_CROSS_ORIGIN_BLOCKED_MESSAGE,
    };
  }
  return { allowed: true };
}

/** `fetchAvailableAiModels` 的入参。 */
export interface FetchAvailableAiModelsOptions {
  readonly driver: SqliteDriver;
  readonly secretStore: SecretKeyValueStore;
  readonly draftProvider: AiProvider;
  readonly draftBaseUrl: string;
  readonly draftApiKey: string;
  readonly signal?: AiAbortSignal;
  readonly fetch?: AiFetchLike;
  readonly timeoutMs?: number;
}

/** `fetchAvailableAiModels` 的判别联合结果（绝不携带明文密钥）。 */
export type FetchAiModelsOutcome =
  | { readonly ok: true; readonly models: readonly AiModelDescriptor[] }
  | { readonly ok: false; readonly kind: 'aborted' }
  | { readonly ok: false; readonly kind: 'cross_origin_blocked'; readonly message: string }
  | { readonly ok: false; readonly kind: 'key_missing'; readonly message: string }
  | {
      readonly ok: false;
      readonly kind: 'error';
      readonly code: AiErrorCode;
      readonly message: string;
    };

/** 读取外部取消状态（用函数间接读取，避免 TS 对 readonly 属性的跨 await 收窄）。 */
function isSignalAborted(signal: AiAbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

/**
 * 按当前草稿拉取可用模型列表。
 *
 * - 草稿 Key 非空：仅用草稿 Key，不读写安全存储、不写 SQLite；
 * - 草稿 Key 留空：读取已存配置，缺 Key 返回 `key_missing`，跨端点返回
 *   `cross_origin_blocked`（fetch 0 次），完全同源才复用已存密钥；
 * - 用户主动取消（`signal.aborted`）静默返回 `aborted`，绝不误报成超时；
 * - 其他失败一律转成安全中文文案，绝不拼接原始异常或密钥。
 */
export async function fetchAvailableAiModels(
  options: FetchAvailableAiModelsOptions,
): Promise<FetchAiModelsOutcome> {
  if (isSignalAborted(options.signal)) {
    return { ok: false, kind: 'aborted' };
  }

  let apiKey: string;
  if (options.draftApiKey.trim().length > 0) {
    apiKey = options.draftApiKey;
  } else {
    let savedOrigin: SavedAiOrigin;
    let rawSecret: string | null;
    try {
      savedOrigin = await readStoredOriginStrict(options.driver);
      rawSecret = await options.secretStore.getSecret(AI_API_KEY_SECRET);
    } catch {
      // 安全存储 / SQLite 读取失败绝不降级成「无密钥」，统一脱敏为网络类错误。
      if (isSignalAborted(options.signal)) {
        return { ok: false, kind: 'aborted' };
      }
      return {
        ok: false,
        kind: 'error',
        code: 'ai.network',
        message: getErrorCopy('ai.network').message,
      };
    }
    if (isSignalAborted(options.signal)) {
      return { ok: false, kind: 'aborted' };
    }
    if (rawSecret === null || rawSecret.trim().length === 0) {
      return { ok: false, kind: 'key_missing', message: AI_MODEL_KEY_MISSING_MESSAGE };
    }
    const blocked = isCrossOriginStoredKeyBlocked({
      hasStoredApiKey: true,
      draftApiKey: '',
      draftProvider: options.draftProvider,
      draftBaseUrl: options.draftBaseUrl,
      savedOrigin,
    });
    if (blocked) {
      return {
        ok: false,
        kind: 'cross_origin_blocked',
        message: AI_CROSS_ORIGIN_BLOCKED_MESSAGE,
      };
    }
    apiKey = rawSecret;
  }

  try {
    const models = await listAiModels({
      provider: options.draftProvider,
      apiKey,
      baseUrl: resolveEffectiveBaseUrl({
        provider: options.draftProvider,
        baseUrl: options.draftBaseUrl,
      }),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    return { ok: true, models };
  } catch (error) {
    if (isSignalAborted(options.signal)) {
      return { ok: false, kind: 'aborted' };
    }
    if (error instanceof AiClientError) {
      if (error.code === 'ai.key_missing') {
        return { ok: false, kind: 'key_missing', message: AI_MODEL_KEY_MISSING_MESSAGE };
      }
      return {
        ok: false,
        kind: 'error',
        code: error.code,
        message: getErrorCopy(error.code).message,
      };
    }
    return {
      ok: false,
      kind: 'error',
      code: 'ai.network',
      message: getErrorCopy('ai.network').message,
    };
  }
}
