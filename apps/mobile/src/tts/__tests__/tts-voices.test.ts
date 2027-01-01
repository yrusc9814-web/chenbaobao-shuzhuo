/**
 * 朗读音色常量与纯函数（VAN-429）。
 *
 * 纯 Node 运行：不加载 React Native / Expo 运行时。
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TTS_VOICE_ID,
  formatVoiceSizeMb,
  normalizeTtsSleepTimer,
  normalizeTtsSpeed,
  normalizeTtsVoiceId,
  resolveVoiceDeletionFallback,
  resolveVoiceMirrorUrls,
  resolveVoiceSpec,
  TTS_DOWNLOADABLE_VOICE_IDS,
  TTS_FALLBACK_BASE_URL,
  TTS_MODEL_COMMIT,
  TTS_PRIMARY_BASE_URL,
  TTS_VOICES,
  TTS_YOMI_ASSET,
  verifyDownloadedVoiceDigest,
} from '../tts-voices';

describe('官方音色常量（与 Rust / Kotlin 逐字节一致）', () => {
  it('固定提交与主备源基址', () => {
    expect(TTS_MODEL_COMMIT).toBe('71f78eee0a7c6c8b4baec279e146149ae69ad8e4');
    expect(TTS_PRIMARY_BASE_URL).toBe(
      'https://hf-mirror.com/kevinzhow/mili-tts/resolve/71f78eee0a7c6c8b4baec279e146149ae69ad8e4',
    );
    expect(TTS_FALLBACK_BASE_URL).toBe(
      'https://huggingface.co/kevinzhow/mili-tts/resolve/71f78eee0a7c6c8b4baec279e146149ae69ad8e4',
    );
  });

  it('三枚音色体积 / SHA-256 / 路径 / 标签', () => {
    expect(TTS_VOICES.map((voice) => voice.voiceId)).toEqual(['suqing', 'linxi', 'luchuan']);
    expect(TTS_VOICES.map((voice) => voice.name)).toEqual(['苏晴', '林溪', '陆川']);
    expect(TTS_VOICES.map((voice) => voice.label)).toEqual([
      '温润女声 · 内置',
      '清亮女声 · 4.8 MB',
      '沉稳男声 · 4.8 MB',
    ]);

    const [suqing, linxi, luchuan] = TTS_VOICES;
    expect(suqing).toMatchObject({
      voiceId: 'suqing',
      isBundled: true,
      remotePath: 'mili-tts-zh/mili-tts-zh-suqing-q8_0.gguf',
      assetPath: 'tts/mili-tts-zh-suqing-q8_0.gguf',
      sizeBytes: 5054688,
      sha256: '37d2f9f1754fe12b677038dc17d2cbfef2ca4c29d0d1af244312efb31af5c8f0',
    });
    expect(linxi).toMatchObject({
      voiceId: 'linxi',
      isBundled: false,
      remotePath: 'mili-tts-zh/mili-tts-zh-linxi-q8_0.gguf',
      sizeBytes: 5054688,
      sha256: '8896fa5bcf90febedffa89674152c9da0a23a58ae4e03b5997af30d185a0c12e',
    });
    expect(luchuan).toMatchObject({
      voiceId: 'luchuan',
      isBundled: false,
      remotePath: 'mili-tts-zh/mili-tts-zh-luchuan-q8_0.gguf',
      sizeBytes: 5054688,
      sha256: '4628d5b23f1f43fc59fee7ba1264cd3b62963849cc3648ccb3e2e3e2db86193e',
    });
  });

  it('辅助分词模型（yomi）资产常量', () => {
    expect(TTS_YOMI_ASSET).toMatchObject({
      remotePath: 'mili-yomi-zh/mili-yomi-zh-q4_1.gguf',
      assetPath: 'tts/mili-yomi-zh-q4_1.gguf',
      sizeBytes: 1969088,
      sha256: 'fe32d8f5f578ffae197ff47a2e3851adc4b15ceafe1a2394245f40fe69d10a7d',
    });
    expect(TTS_YOMI_ASSET.urls).toEqual([
      `${TTS_PRIMARY_BASE_URL}/mili-yomi-zh/mili-yomi-zh-q4_1.gguf`,
      `${TTS_FALLBACK_BASE_URL}/mili-yomi-zh/mili-yomi-zh-q4_1.gguf`,
    ]);
  });

  it('默认音色与可下载音色清单', () => {
    expect(DEFAULT_TTS_VOICE_ID).toBe('suqing');
    expect(TTS_DOWNLOADABLE_VOICE_IDS).toEqual(['linxi', 'luchuan']);
  });
});

describe('resolveVoiceMirrorUrls', () => {
  it('内置 suqing 返回空数组', () => {
    expect(resolveVoiceMirrorUrls('suqing')).toEqual([]);
  });

  it('linxi 与 luchuan 均按主源在前、备源在后返回两枚 URL', () => {
    expect(resolveVoiceMirrorUrls('linxi')).toEqual([
      `${TTS_PRIMARY_BASE_URL}/mili-tts-zh/mili-tts-zh-linxi-q8_0.gguf`,
      `${TTS_FALLBACK_BASE_URL}/mili-tts-zh/mili-tts-zh-linxi-q8_0.gguf`,
    ]);
    expect(resolveVoiceMirrorUrls('luchuan')).toEqual([
      `${TTS_PRIMARY_BASE_URL}/mili-tts-zh/mili-tts-zh-luchuan-q8_0.gguf`,
      `${TTS_FALLBACK_BASE_URL}/mili-tts-zh/mili-tts-zh-luchuan-q8_0.gguf`,
    ]);
  });

  it('resolveVoiceSpec 对非法 id 回落 suqing', () => {
    expect(resolveVoiceSpec('suqing').voiceId).toBe('suqing');
    expect(resolveVoiceSpec('unknown' as never).voiceId).toBe('suqing');
  });
});

describe('resolveVoiceDeletionFallback', () => {
  it('删除当前在用的 linxi 回落 suqing', () => {
    expect(resolveVoiceDeletionFallback('linxi', 'linxi')).toBe('suqing');
  });

  it('删除非当前在用音色时保持当前选择', () => {
    expect(resolveVoiceDeletionFallback('linxi', 'luchuan')).toBe('linxi');
    expect(resolveVoiceDeletionFallback('luchuan', 'linxi')).toBe('luchuan');
  });

  it('删除内置 suqing 不改变当前选择', () => {
    expect(resolveVoiceDeletionFallback('suqing', 'suqing')).toBe('suqing');
    expect(resolveVoiceDeletionFallback('linxi', 'suqing')).toBe('linxi');
  });


  it('当前音色为 null 时回落 suqing', () => {
    expect(resolveVoiceDeletionFallback(null, 'linxi')).toBe('suqing');
  });
});

describe('归一化函数', () => {
  it('normalizeTtsSpeed 只认 0.8 / 1.0 / 1.2 / 1.5 与数字字符串', () => {
    expect(normalizeTtsSpeed(0.8)).toBe(0.8);
    expect(normalizeTtsSpeed(1.0)).toBe(1.0);
    expect(normalizeTtsSpeed(1.2)).toBe(1.2);
    expect(normalizeTtsSpeed(1.5)).toBe(1.5);
    expect(normalizeTtsSpeed('0.8')).toBe(0.8);
    expect(normalizeTtsSpeed('1.5')).toBe(1.5);
    expect(normalizeTtsSpeed(9)).toBe(1.0);
    expect(normalizeTtsSpeed(0)).toBe(1.0);
    expect(normalizeTtsSpeed('abc')).toBe(1.0);
    expect(normalizeTtsSpeed(null)).toBe(1.0);
    expect(normalizeTtsSpeed(undefined)).toBe(1.0);
    expect(normalizeTtsSpeed(Number.NaN)).toBe(1.0);
  });

  it('normalizeTtsSleepTimer 非法值回落 off', () => {
    for (const preset of ['off', '15m', '30m', '45m', '60m', 'end_of_chapter'] as const) {
      expect(normalizeTtsSleepTimer(preset)).toBe(preset);
    }
    expect(normalizeTtsSleepTimer('10m')).toBe('off');
    expect(normalizeTtsSleepTimer('')).toBe('off');
    expect(normalizeTtsSleepTimer(15)).toBe('off');
    expect(normalizeTtsSleepTimer(null)).toBe('off');
    expect(normalizeTtsSleepTimer(undefined)).toBe('off');
  });

  it('normalizeTtsVoiceId 非法值回落 suqing', () => {
    expect(normalizeTtsVoiceId('suqing')).toBe('suqing');
    expect(normalizeTtsVoiceId('linxi')).toBe('linxi');
    expect(normalizeTtsVoiceId('luchuan')).toBe('luchuan');
    expect(normalizeTtsVoiceId('unknown')).toBe('suqing');
    expect(normalizeTtsVoiceId('')).toBe('suqing');
    expect(normalizeTtsVoiceId(null)).toBe('suqing');
    expect(normalizeTtsVoiceId(undefined)).toBe('suqing');
  });
});

describe('verifyDownloadedVoiceDigest', () => {
  const suqing = TTS_VOICES[0]!;

  it('字节数与哈希均匹配时通过', () => {
    expect(verifyDownloadedVoiceDigest('suqing', suqing.sizeBytes, suqing.sha256)).toBe(true);
  });

  it('大写 hex 同样通过', () => {
    expect(
      verifyDownloadedVoiceDigest('suqing', suqing.sizeBytes, suqing.sha256.toUpperCase()),
    ).toBe(true);
  });

  it('字节数不符或哈希不符时失败', () => {
    expect(verifyDownloadedVoiceDigest('suqing', suqing.sizeBytes + 1, suqing.sha256)).toBe(
      false,
    );
    expect(
      verifyDownloadedVoiceDigest(
        'suqing',
        suqing.sizeBytes,
        '0000000000000000000000000000000000000000000000000000000000000000',
      ),
    ).toBe(false);
    // 不同音色的哈希不能混用。
    expect(
      verifyDownloadedVoiceDigest('linxi', suqing.sizeBytes, suqing.sha256),
    ).toBe(false);
  });

  it('未知 voiceId 直接拒绝（不再回落 suqing 规格）', () => {
    expect(
      verifyDownloadedVoiceDigest('unknown' as never, suqing.sizeBytes, suqing.sha256),
    ).toBe(false);
    expect(
      verifyDownloadedVoiceDigest('' as never, suqing.sizeBytes, suqing.sha256),
    ).toBe(false);
    expect(
      verifyDownloadedVoiceDigest(null as never, suqing.sizeBytes, suqing.sha256),
    ).toBe(false);
  });
});

describe('formatVoiceSizeMb', () => {
  it('保留 1 位小数', () => {
    expect(formatVoiceSizeMb(5054688)).toBe('4.8 MB');
    expect(formatVoiceSizeMb(1969088)).toBe('1.9 MB');
    expect(formatVoiceSizeMb(0)).toBe('0.0 MB');
    expect(formatVoiceSizeMb(Number.NaN)).toBe('0.0 MB');
  });
});
