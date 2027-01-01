/**
 * 朗读音色与模型资产常量（VAN-429）。
 *
 * 纯 TS 常量与纯函数，零 React Native / Expo 运行时依赖：
 * 下载地址、字节数、SHA-256 必须与 Rust / Kotlin 侧逐字节一致。
 */
import type { TtsSleepTimerPreset, TtsSpeed, TtsVoiceId } from '../../modules/glint-tts/src';

export type { TtsSleepTimerPreset, TtsSpeed, TtsVoiceId };

/** 固定模型提交（主备源共用同一份资产）。 */
export const TTS_MODEL_COMMIT = '71f78eee0a7c6c8b4baec279e146149ae69ad8e4';

/** 主下载源基址。 */
export const TTS_PRIMARY_BASE_URL = `https://hf-mirror.com/kevinzhow/mili-tts/resolve/${TTS_MODEL_COMMIT}`;

/** 备用下载源基址。 */
export const TTS_FALLBACK_BASE_URL = `https://huggingface.co/kevinzhow/mili-tts/resolve/${TTS_MODEL_COMMIT}`;

/** 音色资产规格。 */
export interface TtsVoiceSpec {
  readonly voiceId: TtsVoiceId;
  readonly name: string;
  readonly label: string;
  readonly isBundled: boolean;
  readonly remotePath: string;
  readonly assetPath?: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly urls: readonly string[];
}

/** 辅助分词模型资产规格。 */
export interface TtsYomiAssetSpec {
  readonly remotePath: string;
  readonly assetPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly urls: readonly string[];
}

function buildMirrorUrls(remotePath: string): readonly string[] {
  return Object.freeze([
    `${TTS_PRIMARY_BASE_URL}/${remotePath}`,
    `${TTS_FALLBACK_BASE_URL}/${remotePath}`,
  ]);
}

const SUQING_VOICE: TtsVoiceSpec = Object.freeze({
  voiceId: 'suqing',
  name: '苏晴',
  label: '温润女声 · 内置',
  isBundled: true,
  remotePath: 'mili-tts-zh/mili-tts-zh-suqing-q8_0.gguf',
  assetPath: 'tts/mili-tts-zh-suqing-q8_0.gguf',
  sizeBytes: 5054688,
  sha256: '37d2f9f1754fe12b677038dc17d2cbfef2ca4c29d0d1af244312efb31af5c8f0',
  urls: Object.freeze([]),
});

const LINXI_VOICE: TtsVoiceSpec = Object.freeze({
  voiceId: 'linxi',
  name: '林溪',
  label: '清亮女声 · 4.8 MB',
  isBundled: false,
  remotePath: 'mili-tts-zh/mili-tts-zh-linxi-q8_0.gguf',
  sizeBytes: 5054688,
  sha256: '8896fa5bcf90febedffa89674152c9da0a23a58ae4e03b5997af30d185a0c12e',
  urls: buildMirrorUrls('mili-tts-zh/mili-tts-zh-linxi-q8_0.gguf'),
});

const LUCHUAN_VOICE: TtsVoiceSpec = Object.freeze({
  voiceId: 'luchuan',
  name: '陆川',
  label: '沉稳男声 · 4.8 MB',
  isBundled: false,
  remotePath: 'mili-tts-zh/mili-tts-zh-luchuan-q8_0.gguf',
  sizeBytes: 5054688,
  sha256: '4628d5b23f1f43fc59fee7ba1264cd3b62963849cc3648ccb3e2e3e2db86193e',
  urls: buildMirrorUrls('mili-tts-zh/mili-tts-zh-luchuan-q8_0.gguf'),
});

/** 官方音色清单（唯一真源，顺序与界面一致）。 */
export const TTS_VOICES: readonly TtsVoiceSpec[] = Object.freeze([
  SUQING_VOICE,
  LINXI_VOICE,
  LUCHUAN_VOICE,
]);

const TTS_VOICE_BY_ID: Readonly<Record<TtsVoiceId, TtsVoiceSpec>> = Object.freeze({
  suqing: SUQING_VOICE,
  linxi: LINXI_VOICE,
  luchuan: LUCHUAN_VOICE,
});

/** 辅助分词模型（yomi）资产。 */
export const TTS_YOMI_ASSET: TtsYomiAssetSpec = Object.freeze({
  remotePath: 'mili-yomi-zh/mili-yomi-zh-q4_1.gguf',
  assetPath: 'tts/mili-yomi-zh-q4_1.gguf',
  sizeBytes: 1969088,
  sha256: 'fe32d8f5f578ffae197ff47a2e3851adc4b15ceafe1a2394245f40fe69d10a7d',
  urls: buildMirrorUrls('mili-yomi-zh/mili-yomi-zh-q4_1.gguf'),
});

/** 默认音色。 */
export const DEFAULT_TTS_VOICE_ID: TtsVoiceId = 'suqing';

/** 可下载（非内置）音色清单。 */
export const TTS_DOWNLOADABLE_VOICE_IDS = ['linxi', 'luchuan'] as const;

/** 按音色 id 取规格；非法输入安全回落 `suqing`。 */
export function resolveVoiceSpec(voiceId: TtsVoiceId): TtsVoiceSpec {
  return TTS_VOICE_BY_ID[normalizeTtsVoiceId(voiceId)];
}

/** 返回该音色的下载镜像 URL 列表；内置音色返回空数组。 */
export function resolveVoiceMirrorUrls(voiceId: TtsVoiceId): readonly string[] {
  return resolveVoiceSpec(voiceId).urls;
}

/**
 * 计算删除某音色后的当前音色回落值：
 * - 删除的是当前在用音色 → 回落 `suqing`；
 * - 其余情况保持当前音色不变（`activeVoiceId` 为 null 时回落 `suqing`）；
 * - 删除内置 `suqing` 不改变当前选择。
 */
export function resolveVoiceDeletionFallback(
  activeVoiceId: TtsVoiceId | null,
  deletedVoiceId: TtsVoiceId,
): TtsVoiceId {
  const current = normalizeTtsVoiceId(activeVoiceId);
  if (normalizeTtsVoiceId(deletedVoiceId) === DEFAULT_TTS_VOICE_ID) {
    return current;
  }
  if (current === normalizeTtsVoiceId(deletedVoiceId)) {
    return DEFAULT_TTS_VOICE_ID;
  }
  return current;
}

/** 校验已下载音色的字节数与 SHA-256（大小写不敏感）；未知 voiceId 直接失败，绝不回落默认音色。 */
export function verifyDownloadedVoiceDigest(
  voiceId: TtsVoiceId,
  bytesLength: number,
  sha256Hex: string,
): boolean {
  if (typeof voiceId !== 'string' || !(TTS_VOICE_IDS as readonly string[]).includes(voiceId)) {
    return false;
  }
  if (typeof bytesLength !== 'number' || !Number.isFinite(bytesLength)) {
    return false;
  }
  if (typeof sha256Hex !== 'string') {
    return false;
  }
  const spec = resolveVoiceSpec(voiceId);
  return (
    bytesLength === spec.sizeBytes &&
    sha256Hex.trim().toLowerCase() === spec.sha256.toLowerCase()
  );
}

/** 将字节数格式化为保留 1 位小数的 MB 文本（如 `4.8 MB`）。 */
export function formatVoiceSizeMb(sizeBytes: number): string {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return '0.0 MB';
  }
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 语速归一化：只认 0.8 / 1.0 / 1.2 / 1.5（含数字字符串），其余回落 1.0。 */
export function normalizeTtsSpeed(value: unknown): TtsSpeed {
  let numeric: number;
  if (typeof value === 'number') {
    numeric = value;
  } else if (typeof value === 'string' && value.trim().length > 0) {
    numeric = Number(value);
  } else {
    return 1.0;
  }
  if (!Number.isFinite(numeric)) {
    return 1.0;
  }
  if (numeric === 0.8) {
    return 0.8;
  }
  if (numeric === 1.0) {
    return 1.0;
  }
  if (numeric === 1.2) {
    return 1.2;
  }
  if (numeric === 1.5) {
    return 1.5;
  }
  return 1.0;
}

const TTS_SLEEP_TIMER_PRESETS: readonly TtsSleepTimerPreset[] = [
  'off',
  '15m',
  '30m',
  '45m',
  '60m',
  'end_of_chapter',
];

/** 定时关闭归一化：非法值回落 `off`。 */
export function normalizeTtsSleepTimer(value: unknown): TtsSleepTimerPreset {
  return typeof value === 'string' &&
    (TTS_SLEEP_TIMER_PRESETS as readonly string[]).includes(value)
    ? (value as TtsSleepTimerPreset)
    : 'off';
}

const TTS_VOICE_IDS: readonly TtsVoiceId[] = ['suqing', 'linxi', 'luchuan'];

/** 音色 id 归一化：非法值回落 `suqing`。 */
export function normalizeTtsVoiceId(value: unknown): TtsVoiceId {
  return typeof value === 'string' && (TTS_VOICE_IDS as readonly string[]).includes(value)
    ? (value as TtsVoiceId)
    : DEFAULT_TTS_VOICE_ID;
}
