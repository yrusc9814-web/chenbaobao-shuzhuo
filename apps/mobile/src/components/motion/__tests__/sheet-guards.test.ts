/**
 * 抽屉守卫纯函数与同步单飞锁（阻断-4 连点被吞、高频-3 关闭穿透、高频-2 自动长高 / 键盘内边距）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { createSingleFlight } from '../single-flight';
import {
  CREATE_PRESS_GUARD_MS,
  PASTE_ERROR_COPY,
  resolveAutoGrowHeight,
  resolveKeyboardBottomPadding,
  shouldAdvanceSheetSession,
  shouldAutoCloseSheetAfterRestore,
  shouldIgnoreCreatePress,
} from '../sheet-guards';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createSingleFlight', () => {
  it('连续 5 次同步调用只启动 1 次，其余返回 null', async () => {
    const flight = createSingleFlight();
    const gate = deferred<boolean>();
    let started = 0;
    const task = (): Promise<boolean> => {
      started += 1;
      return gate.promise;
    };
    const results = [
      flight.run(task),
      flight.run(task),
      flight.run(task),
      flight.run(task),
      flight.run(task),
    ];
    // 占锁是同步的：调用方在同一 tick 内就能看到 busy。
    expect(started).toBe(1);
    expect(flight.isBusy()).toBe(true);
    gate.resolve(true);
    expect(await Promise.all(results)).toEqual([true, null, null, null, null]);
    expect(flight.isBusy()).toBe(false);
  });

  it('任务完成后可以再次提交', async () => {
    const flight = createSingleFlight();
    await expect(flight.run(async () => 'first')).resolves.toBe('first');
    await expect(flight.run(async () => 'second')).resolves.toBe('second');
    expect(flight.isBusy()).toBe(false);
  });

  it('任务抛错时复位并原样抛出', async () => {
    const flight = createSingleFlight();
    await expect(
      flight.run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(flight.isBusy()).toBe(false);
    await expect(flight.run(async () => 'again')).resolves.toBe('again');
  });

  it('reset 允许宿主强制解锁', () => {
    const flight = createSingleFlight();
    void flight.run(() => new Promise<never>(() => undefined));
    expect(flight.isBusy()).toBe(true);
    flight.reset();
    expect(flight.isBusy()).toBe(false);
  });
});

describe('PASTE_ERROR_COPY', () => {
  it('拒绝与异常分别给出可读的内联错误文案', () => {
    expect(PASTE_ERROR_COPY.rejected).toBe('这次没有存进去，请再试一次');
    expect(PASTE_ERROR_COPY.error).toBe('保存没有成功，请稍后再试');
  });
});

describe('shouldIgnoreCreatePress', () => {
  const closedAt = 10_000;

  it('从未关闭过抽屉时不忽略', () => {
    expect(shouldIgnoreCreatePress({ nowMs: 12_000, lastSheetClosedAtMs: null })).toBe(false);
  });

  it('关闭后 500ms 内忽略点击', () => {
    expect(shouldIgnoreCreatePress({ nowMs: closedAt + 0, lastSheetClosedAtMs: closedAt })).toBe(
      true,
    );
    expect(
      shouldIgnoreCreatePress({
        nowMs: closedAt + CREATE_PRESS_GUARD_MS - 1,
        lastSheetClosedAtMs: closedAt,
      }),
    ).toBe(true);
  });

  it('关闭满 500ms 后放行', () => {
    expect(
      shouldIgnoreCreatePress({ nowMs: closedAt + CREATE_PRESS_GUARD_MS, lastSheetClosedAtMs: closedAt }),
    ).toBe(false);
  });

  it('时钟回拨（now < closedAt）不误伤', () => {
    expect(shouldIgnoreCreatePress({ nowMs: closedAt - 50, lastSheetClosedAtMs: closedAt })).toBe(
      false,
    );
  });
});

describe('N02 抽屉会话代次与恢复来源隔离', () => {
  it('关闭或从关闭态重新打开时递增会话代次；同一会话内切换档位不递增', () => {
    expect(shouldAdvanceSheetSession(-1, 1)).toBe(true);
    expect(shouldAdvanceSheetSession(1, -1)).toBe(true);
    expect(shouldAdvanceSheetSession(0, 1)).toBe(false);
    expect(shouldAdvanceSheetSession(1, 2)).toBe(false);
    expect(shouldAdvanceSheetSession(-1, -1)).toBe(true);
  });

  it('只有同一会话仍打开、停在导入列表且全部找回时才自动收起', () => {
    const base = {
      triggeredFromSheet: true,
      restoreSessionId: 3,
      sheetSessionId: 3,
      sheetIndex: 1,
      isCheckin: false,
      pasteOpen: false,
      dismissedBuiltinPackCount: 0,
    };
    expect(shouldAutoCloseSheetAfterRestore(base)).toBe(true);
    // 关闭重开后已是新会话：旧恢复来源立即失效（不自动关掉新会话）。
    expect(shouldAutoCloseSheetAfterRestore({ ...base, sheetSessionId: 4 })).toBe(false);
    // 非抽屉内触发（书房底部卡片）绝不自动关抽屉。
    expect(shouldAutoCloseSheetAfterRestore({ ...base, triggeredFromSheet: false })).toBe(false);
    // 其余条件任一不满足都不收起。
    expect(shouldAutoCloseSheetAfterRestore({ ...base, sheetIndex: -1 })).toBe(false);
    expect(shouldAutoCloseSheetAfterRestore({ ...base, isCheckin: true })).toBe(false);
    expect(shouldAutoCloseSheetAfterRestore({ ...base, pasteOpen: true })).toBe(false);
    expect(
      shouldAutoCloseSheetAfterRestore({ ...base, dismissedBuiltinPackCount: 1 }),
    ).toBe(false);
  });

  it('MultiDetentSpringSheet 接入会话 key 与恢复来源代次守卫', () => {
    const sheetSource = readSource('../MultiDetentSpringSheet.tsx');
    expect(sheetSource).toContain('const [sheetSessionId, setSheetSessionId] = useState(0);');
    expect(sheetSource).toContain('key={sheetSessionId}');
    expect(sheetSource).toContain('restoreSheetSessionRef.current = sheetSessionId;');
    expect(sheetSource).toContain('shouldAutoCloseSheetAfterRestore({');
  });
});

describe('resolveAutoGrowHeight', () => {
  const limits = { min: 96, max: 200 };

  it('内容矮于下限时取下限', () => {
    expect(resolveAutoGrowHeight(40, limits)).toBe(96);
  });

  it('内容高度落在区间内时跟随内容', () => {
    expect(resolveAutoGrowHeight(140, limits)).toBe(140);
  });

  it('内容超过上限时钳制到上限（交给内部滚动）', () => {
    expect(resolveAutoGrowHeight(900, limits)).toBe(200);
  });

  it('非法高度回落下限', () => {
    expect(resolveAutoGrowHeight(Number.NaN, limits)).toBe(96);
  });
});

describe('resolveKeyboardBottomPadding', () => {
  it('无键盘时只给安全区 + 基础留白', () => {
    expect(
      resolveKeyboardBottomPadding({ keyboardHeight: 0, bottomInset: 24, base: 16 }),
    ).toBe(40);
  });

  it('键盘弹起时叠加键盘高度', () => {
    expect(
      resolveKeyboardBottomPadding({ keyboardHeight: 300, bottomInset: 24, base: 16 }),
    ).toBe(340);
  });

  it('键盘弹起时才叠加额外留白', () => {
    expect(
      resolveKeyboardBottomPadding({ keyboardHeight: 300, bottomInset: 0, base: 0, extra: 12 }),
    ).toBe(312);
    expect(
      resolveKeyboardBottomPadding({ keyboardHeight: 0, bottomInset: 0, base: 0, extra: 12 }),
    ).toBe(0);
  });
});
