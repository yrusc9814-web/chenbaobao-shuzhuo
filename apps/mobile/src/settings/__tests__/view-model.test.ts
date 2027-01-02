/**
 * 设置页纯视图逻辑测试（VAN-247）：时间格式化 / 环形平移 / 厂商文案 / 同步摘要。
 */
import { describe, expect, it } from 'vitest';

import { AI_PROVIDERS, DEFAULT_AI_BASE_URLS, DEFAULT_AI_MODELS } from '@glint/core';
import type { AiModelDescriptor } from '@glint/core';

import {
  AI_MODEL_PICKER_VISIBLE_LIMIT,
  REMINDER_TIME_PRESETS,
  buildAiProviderChips,
  describeAiApiKeyHint,
  describeAiBaseUrlHint,
  describeAiProvider,
  filterAiModelOptions,
  formatReminderTime,
  isReminderPresetSelected,
  maskStoredApiKey,
  permissionGuidanceCopy,
  placeholderBaseUrl,
  placeholderModel,
  shiftReminderTime,
  summarizeSyncStatus,
} from '../view-model';

describe('formatReminderTime', () => {
  it('两位补零', () => {
    expect(formatReminderTime(8, 0)).toBe('08:00');
    expect(formatReminderTime(20, 30)).toBe('20:30');
    expect(formatReminderTime(0, 5)).toBe('00:05');
    expect(formatReminderTime(23, 59)).toBe('23:59');
  });

  it('非法输入回落 20:30', () => {
    expect(formatReminderTime(24, 0)).toBe('20:30');
    expect(formatReminderTime(-1, 30)).toBe('20:30');
    expect(formatReminderTime(8, 60)).toBe('20:30');
    expect(formatReminderTime(8.5, 0)).toBe('20:30');
    expect(formatReminderTime(Number.NaN, 0)).toBe('20:30');
  });
});

describe('shiftReminderTime', () => {
  it('同日平移', () => {
    expect(shiftReminderTime(20, 30, 15)).toEqual({ hour: 20, minute: 45 });
    expect(shiftReminderTime(20, 30, -15)).toEqual({ hour: 20, minute: 15 });
  });

  it('跨日环形回绕', () => {
    expect(shiftReminderTime(23, 50, 15)).toEqual({ hour: 0, minute: 5 });
    expect(shiftReminderTime(0, 5, -15)).toEqual({ hour: 23, minute: 50 });
  });

  it('跨周（超过 24h）仍落在当天时刻', () => {
    expect(shiftReminderTime(20, 30, 24 * 60)).toEqual({ hour: 20, minute: 30 });
    expect(shiftReminderTime(20, 30, 7 * 24 * 60 + 15)).toEqual({ hour: 20, minute: 45 });
    expect(shiftReminderTime(20, 30, -7 * 24 * 60 - 15)).toEqual({ hour: 20, minute: 15 });
  });

  it('非法输入回落 20:30', () => {
    expect(shiftReminderTime(24, 0, 15)).toEqual({ hour: 20, minute: 30 });
    expect(shiftReminderTime(8, 75, 15)).toEqual({ hour: 20, minute: 30 });
    expect(shiftReminderTime(8, 0, Number.NaN)).toEqual({ hour: 20, minute: 30 });
    expect(shiftReminderTime(8, 0, Number.POSITIVE_INFINITY)).toEqual({ hour: 20, minute: 30 });
  });

  it('不修改输入（纯函数）', () => {
    const input = { hour: 23, minute: 50 };
    shiftReminderTime(input.hour, input.minute, 15);
    expect(input).toEqual({ hour: 23, minute: 50 });
  });
});

describe('REMINDER_TIME_PRESETS / isReminderPresetSelected', () => {
  it('四档预设按晨读 / 午间 / 晚间 / 睡前排列', () => {
    expect(REMINDER_TIME_PRESETS).toEqual([
      { label: '08:00 晨读', hour: 8, minute: 0 },
      { label: '12:30 午间', hour: 12, minute: 30 },
      { label: '20:30 晚间', hour: 20, minute: 30 },
      { label: '22:00 睡前', hour: 22, minute: 0 },
    ]);
  });

  it('命中判断只看时分', () => {
    const preset = REMINDER_TIME_PRESETS[2];
    expect(preset).toBeDefined();
    if (preset === undefined) {
      return;
    }
    expect(isReminderPresetSelected(20, 30, preset)).toBe(true);
    expect(isReminderPresetSelected(20, 31, preset)).toBe(false);
    expect(isReminderPresetSelected(21, 30, preset)).toBe(false);
  });
});

describe('maskStoredApiKey', () => {
  it('两态文案', () => {
    expect(maskStoredApiKey(true)).toBe('已存入系统安全存储');
    expect(maskStoredApiKey(false)).toBe('尚未配置密钥');
  });
});

describe('describeAiProvider / buildAiProviderChips', () => {
  it('三厂商中文名', () => {
    expect(describeAiProvider('openai_compatible')).toBe('OpenAI 兼容');
    expect(describeAiProvider('gemini')).toBe('Google Gemini');
    expect(describeAiProvider('anthropic')).toBe('Anthropic');
  });

  it('未知值回落 OpenAI 兼容', () => {
    expect(describeAiProvider('')).toBe('OpenAI 兼容');
    expect(describeAiProvider('mistral')).toBe('OpenAI 兼容');
  });

  it('Chip 顺序与 core AI_PROVIDERS 一致、长度 3', () => {
    const chips = buildAiProviderChips();
    expect(chips).toHaveLength(3);
    expect(chips.map((chip) => chip.value)).toEqual([...AI_PROVIDERS]);
    expect(chips.map((chip) => chip.label)).toEqual(['OpenAI 兼容', 'Google Gemini', 'Anthropic']);
  });
});

describe('placeholderBaseUrl / placeholderModel', () => {
  it('与 core 默认表逐字一致', () => {
    for (const provider of AI_PROVIDERS) {
      expect(placeholderBaseUrl(provider)).toBe(DEFAULT_AI_BASE_URLS[provider]);
      expect(placeholderModel(provider)).toBe(DEFAULT_AI_MODELS[provider]);
    }
  });

  it('未知厂商回落 OpenAI 兼容默认值', () => {
    expect(placeholderBaseUrl('unknown')).toBe(DEFAULT_AI_BASE_URLS.openai_compatible);
    expect(placeholderModel('unknown')).toBe(DEFAULT_AI_MODELS.openai_compatible);
  });
});

describe('describeAiApiKeyHint / describeAiBaseUrlHint', () => {
  it('OpenAI 兼容显式提示 DeepSeek 与硅基流动', () => {
    const keyHint = describeAiApiKeyHint('openai_compatible');
    expect(keyHint).toContain('DeepSeek');
    expect(keyHint).toContain('硅基流动');
    expect(keyHint).toContain('Base URL');

    const baseUrlHint = describeAiBaseUrlHint('openai_compatible');
    expect(baseUrlHint).toContain('DeepSeek');
    expect(baseUrlHint).toContain('硅基流动');
  });

  it('gemini / anthropic 使用各自简明提示', () => {
    expect(describeAiApiKeyHint('gemini')).toBe('保存后只写入系统安全存储，可随时清除。');
    expect(describeAiApiKeyHint('anthropic')).toBe('保存后只写入系统安全存储，可随时清除。');
    expect(describeAiBaseUrlHint('gemini')).toBe('留空则使用该厂商默认地址。');
    expect(describeAiBaseUrlHint('anthropic')).toBe('留空则使用该厂商默认地址。');
  });

  it('未知厂商回落 OpenAI 兼容提示', () => {
    expect(describeAiApiKeyHint('unknown')).toBe(describeAiApiKeyHint('openai_compatible'));
    expect(describeAiBaseUrlHint('unknown')).toBe(describeAiBaseUrlHint('openai_compatible'));
  });
});

describe('summarizeSyncStatus', () => {
  it('有待同步记录时展示待同步条数', () => {
    const summary = summarizeSyncStatus({
      pendingOutboxCount: 3,
      ackedEventCount: 12,
    });
    expect(summary).toEqual({
      queueLabel: '3 条记录等待同步',
    });
  });

  it('无待同步记录时展示已保存条数', () => {
    const summary = summarizeSyncStatus({
      pendingOutboxCount: 0,
      ackedEventCount: 42,
    });
    expect(summary.queueLabel).toBe('42 条记录已在本机妥善保存');
  });

  it('负数 / 非整数按 0 处理', () => {
    const summary = summarizeSyncStatus({
      pendingOutboxCount: -5,
      ackedEventCount: 2.5,
    });
    expect(summary.queueLabel).toBe('0 条记录已在本机妥善保存');
  });
});

describe('permissionGuidanceCopy', () => {
  it('包含「通知权限尚未开启」', () => {
    expect(permissionGuidanceCopy()).toContain('通知权限尚未开启');
    expect(permissionGuidanceCopy()).toContain('系统设置');
    expect(permissionGuidanceCopy()).toContain('“陈饱饱书桌”');
    expect(permissionGuidanceCopy()).not.toContain('“书见”');
  });
});

describe('filterAiModelOptions', () => {
  const models: readonly AiModelDescriptor[] = [
    { id: 'gpt-4o-mini', displayName: 'GPT 4o mini' },
    { id: 'gpt-4.1' },
    { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet' },
    { id: 'GEMINI-PRO', displayName: 'Gemini Pro' },
  ];

  it('空查询（含全空白）返回全部且无隐藏', () => {
    const empty = filterAiModelOptions(models, '');
    expect(empty.visible).toEqual(models);
    expect(empty.totalMatched).toBe(4);
    expect(empty.hiddenCount).toBe(0);

    const blank = filterAiModelOptions(models, '   ');
    expect(blank.visible).toHaveLength(4);
    expect(blank.hiddenCount).toBe(0);
  });

  it('大小写不敏感同时匹配 id 与 displayName', () => {
    const byDisplay = filterAiModelOptions(models, 'SONNET');
    expect(byDisplay.visible.map((item) => item.id)).toEqual(['claude-sonnet-4-5']);
    expect(byDisplay.totalMatched).toBe(1);
    expect(byDisplay.hiddenCount).toBe(0);

    const byId = filterAiModelOptions(models, '  gemini ');
    expect(byId.visible.map((item) => item.id)).toEqual(['GEMINI-PRO']);

    const noMatch = filterAiModelOptions(models, 'none-such');
    expect(noMatch.visible).toHaveLength(0);
    expect(noMatch.totalMatched).toBe(0);
    expect(noMatch.hiddenCount).toBe(0);
  });

  it('超过上限截断并给出 hiddenCount', () => {
    const many: readonly AiModelDescriptor[] = Array.from({ length: 45 }, (_, index) => ({
      id: `model-${String(index).padStart(2, '0')}`,
    }));
    expect(AI_MODEL_PICKER_VISIBLE_LIMIT).toBe(40);
    const result = filterAiModelOptions(many, '  ');
    expect(result.visible).toHaveLength(40);
    expect(result.totalMatched).toBe(45);
    expect(result.hiddenCount).toBe(5);

    const limited = filterAiModelOptions(many, '', 3);
    expect(limited.visible).toHaveLength(3);
    expect(limited.hiddenCount).toBe(42);
  });
});
