/**
 * 知识卡扇形拨卡棘轮阻尼纯数学 helper 单测（VAN-325）。
 *
 * 覆盖：磁吸阻尼曲线、边界橡皮筋、松手棘轮限档（轻拨 ±1、速度判定、
 * 边界钳制、长拖按实时位置落位、单卡组恒 0），以及对组件源码关键点
 * 的只读断言（公式与 helper 保持同步、Release 安全红线）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  applyDetentCurve,
  applyEdgeRubberBand,
  CARD_STEP,
  computeDetentPosition,
  FLICK_MAX_TRANSLATION_FACTOR,
  FLICK_STEP_DISTANCE_FACTOR,
  FLICK_VELOCITY_THRESHOLD,
  resolveDetentEndTarget,
} from '../arc-deck-detent';

describe('磁吸阻尼曲线 applyDetentCurve', () => {
  it('整数槽位是固定点：负数、0、正数、小数步距输入均原样输出', () => {
    for (const v of [-3, -1, 0, 1, 2, 4.5, 7]) {
      expect(applyDetentCurve(v)).toBeCloseTo(v, 12);
    }
  });

  it('靠近整点的小数部分被拉近：u=0.1 输出小于 0.1', () => {
    const out = applyDetentCurve(2.1);
    expect(out).toBeGreaterThan(2);
    expect(out).toBeLessThan(2.1);
  });

  it('接近 1 的小数部分被拉向 1：u=0.9 输出大于 0.9', () => {
    const out = applyDetentCurve(2.9);
    expect(out).toBeGreaterThan(2.9);
    expect(out).toBeLessThan(3);
  });

  it('中点 u=0.5 保持不动', () => {
    expect(applyDetentCurve(2.5)).toBeCloseTo(2.5, 12);
    expect(applyDetentCurve(-1.5)).toBeCloseTo(-1.5, 12);
  });

  it('在每个单元区间内连续且单调不减', () => {
    const steps = 200;
    for (let base = -2; base <= 2; base += 1) {
      let prev = applyDetentCurve(base);
      for (let i = 1; i <= steps; i += 1) {
        const x = base + i / steps;
        const cur = applyDetentCurve(x);
        expect(cur).toBeGreaterThanOrEqual(prev - 1e-12);
        // 连续性：相邻采样差受最大导数约束（1 + 2π·0.14 ≈ 1.88 / 单位）。
        expect(cur - prev).toBeLessThanOrEqual(
          (1 + 2 * Math.PI * 0.14) / steps + 1e-9,
        );
        prev = cur;
      }
    }
  });
});

describe('边界橡皮筋 applyEdgeRubberBand', () => {
  it('区间 [0, maxIndex] 内部原样返回', () => {
    expect(applyEdgeRubberBand(0, 4)).toBe(0);
    expect(applyEdgeRubberBand(2.37, 4)).toBe(2.37);
    expect(applyEdgeRubberBand(4, 4)).toBe(4);
  });

  it('越界部分乘 0.15 折算', () => {
    expect(applyEdgeRubberBand(-1, 4)).toBeCloseTo(-0.15, 12);
    expect(applyEdgeRubberBand(5, 4)).toBeCloseTo(4.15, 12);
  });

  it('最大越界 0.28 封顶', () => {
    expect(applyEdgeRubberBand(-10, 4)).toBeCloseTo(-0.28, 12);
    expect(applyEdgeRubberBand(14, 4)).toBeCloseTo(4.28, 12);
  });
});

describe('拖拽落位 computeDetentPosition', () => {
  it('区间内等于起槽加磁吸曲线', () => {
    // 起槽 2，拖过 0.1 张 → 磁吸拉近后略小于 2.1。
    const out = computeDetentPosition(2, -0.1 * CARD_STEP, CARD_STEP, 4);
    expect(out).toBeCloseTo(applyDetentCurve(2.1), 12);
    expect(out).toBeLessThan(2.1);
    expect(out).toBeGreaterThan(2);
  });

  it('起槽 0 向右拖（正位移）产生橡皮筋，越界按 0.15 折算', () => {
    const out = computeDetentPosition(0, 0.5 * CARD_STEP, CARD_STEP, 4);
    expect(out).toBeLessThan(0);
    expect(out).toBeCloseTo(applyEdgeRubberBand(applyDetentCurve(-0.5), 4), 12);
  });

  it('末卡向左拖越界同样橡皮筋封顶', () => {
    const out = computeDetentPosition(4, -3 * CARD_STEP, CARD_STEP, 4);
    expect(out).toBeCloseTo(4.28, 12);
  });
});

describe('松手棘轮限档 resolveDetentEndTarget', () => {
  it('极速向左轻拨也最多 +1 档（velocityX = -5000 不远抛）', () => {
    const target = resolveDetentEndTarget({
      startSlot: 2,
      translationX: -0.25 * CARD_STEP,
      velocityX: -5000,
      currentContinuousIndex: 2.1,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(3);
  });

  it('极速向右轻拨也最多 -1 档', () => {
    const target = resolveDetentEndTarget({
      startSlot: 2,
      translationX: 0.25 * CARD_STEP,
      velocityX: 5000,
      currentContinuousIndex: 1.9,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(1);
  });

  it('微动且无同向速度超阈值时回吸原槽', () => {
    const target = resolveDetentEndTarget({
      startSlot: 2,
      translationX: -0.1 * CARD_STEP,
      velocityX: -100,
      currentContinuousIndex: 1.9,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(2);
  });

  it('位移未过 0.24 但同向速度 >260 时步进 1 档', () => {
    const target = resolveDetentEndTarget({
      startSlot: 1,
      translationX: -0.2 * CARD_STEP,
      velocityX: -300,
      currentContinuousIndex: 1.05,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(2);
  });

  it('位移未过 0.24 且反向速度时不步进', () => {
    // 向左拖（translationX < 0）但速度向右（velocityX > 0）：不同向，回吸原槽。
    const target = resolveDetentEndTarget({
      startSlot: 2,
      translationX: -0.2 * CARD_STEP,
      velocityX: 3000,
      currentContinuousIndex: 2.1,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(2);
  });

  it('首边界：startSlot = 0 向右拖仍为 0', () => {
    const target = resolveDetentEndTarget({
      startSlot: 0,
      translationX: 0.9 * CARD_STEP,
      velocityX: 800,
      currentContinuousIndex: -0.1,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(0);
  });

  it('尾边界：startSlot = maxIndex 向左拖仍为 maxIndex', () => {
    const target = resolveDetentEndTarget({
      startSlot: 4,
      translationX: -0.9 * CARD_STEP,
      velocityX: -800,
      currentContinuousIndex: 4.1,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(4);
  });

  it('慢拖长距离按当前磁吸位置 Math.round 落位，跨多档精准落位', () => {
    const target = resolveDetentEndTarget({
      startSlot: 0,
      translationX: -2.6 * CARD_STEP,
      velocityX: -120,
      currentContinuousIndex: 2.62,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(3);
  });

  it('长拖即便 velocityX 极大也不远抛（不叠加惯性项）', () => {
    const target = resolveDetentEndTarget({
      startSlot: 0,
      translationX: -1.5 * CARD_STEP,
      velocityX: -9000,
      currentContinuousIndex: 1.4,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(1);
  });

  it('maxIndex = 0 时始终为 0（单卡组）', () => {
    for (const translationX of [-5 * CARD_STEP, 5 * CARD_STEP, 0]) {
      const target = resolveDetentEndTarget({
        startSlot: 0,
        translationX,
        velocityX: -5000,
        currentContinuousIndex: 0.3,
        maxIndex: 0,
        cardStep: CARD_STEP,
      });
      expect(target).toBe(0);
    }
  });

  it('threshold 常量与规范一致', () => {
    expect(CARD_STEP).toBe(90);
    expect(FLICK_MAX_TRANSLATION_FACTOR).toBe(1.35);
    expect(FLICK_STEP_DISTANCE_FACTOR).toBe(0.24);
    expect(FLICK_VELOCITY_THRESHOLD).toBe(260);
  });
});

describe('组件源码只读断言（公式同步与红线）', () => {
  const sourcePath = resolve(__dirname, '../ArcCardDeckFanPicker.tsx');
  const source = readFileSync(sourcePath, 'utf8');

  it('包含棘轮阻尼关键实现点', () => {
    expect(source).toContain('CARD_STEP = 90');
    expect(source).toContain('stiffness: 280');
    expect(source).toContain('overshootClamping: true');
    expect(source).toContain('Haptics.selectionAsync()');
    expect(source).toContain('activeDetentSlot');
    expect(source).toContain('runOnJS(triggerDetentHaptic)');
  });

  it('worklet 内联公式与 helper 数值一致（磁吸幅度 / 橡皮筋）', () => {
    // onUpdate worklet 必须内联同等公式，而不是调用 helper 函数。
    expect(source).toContain('0.14 * Math.sin(2 * Math.PI * u)');
    expect(source).toContain('-Math.min(0.28, -damped * 0.15)');
    expect(source).toContain('maxIndex + Math.min(0.28, (damped - maxIndex) * 0.15)');
    // Release 红线：worklet 内不得调用跨模块 helper。
    expect(source).not.toContain('computeDetentPosition(');
    expect(source).not.toContain('resolveDetentEndTarget(');
  });

  it('不再叠加速度惯性远抛', () => {
    expect(source).not.toContain('velocityX * 0.08');
  });
});

/** 从源码中按括号匹配提取指定手势回调的函数文本（例如 `.onEnd((event, success) => { ... })`）。 */
function extractGestureCallback(source: string, hookName: string): { params: string; body: string } {
  const marker = `.${hookName}(`;
  const start = source.indexOf(marker);
  if (start === -1) {
    throw new Error(`未找到手势回调 ${marker}`);
  }
  const paramsStart = source.indexOf('(', start + marker.length);
  const paramsEnd = source.indexOf(')', paramsStart + 1);
  const bodyOpen = source.indexOf('{', paramsEnd + 1);
  let depth = 0;
  let bodyClose = -1;
  for (let i = bodyOpen; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        bodyClose = i;
        break;
      }
    }
  }
  if (bodyClose === -1) {
    throw new Error(`手势回调 ${marker} 大括号未闭合`);
  }
  return {
    params: source.slice(paramsStart + 1, paramsEnd).trim(),
    body: source.slice(bodyOpen + 1, bodyClose),
  };
}

interface MockGestureHarness {
  readonly continuousIndex: { value: number };
  readonly committedIndex: { value: number };
  readonly panStartIndex: { value: number };
  readonly activeDetentSlot: { value: number };
  readonly panSettled: { value: boolean };
  readonly haptics: number[];
  readonly settled: number[];
  readonly animations: Array<{ kind: 'spring' | 'timing'; target: number; duration?: number }>;
  readonly onBegin: () => void;
  readonly onStart: () => void;
  readonly onUpdate: (event: { translationX: number }) => void;
  readonly onEnd: (event: { translationX: number; velocityX: number }, success: boolean) => void;
  readonly onFinalize: (event: unknown, success: boolean) => void;
}

function createGestureHarness(
  source: string,
  options: { initial: number; committed?: number; maxIndex: number; reduceMotion?: boolean },
): MockGestureHarness {
  const continuousIndex = { value: options.initial };
  const committedIndex = { value: options.committed ?? options.initial };
  const panStartIndex = { value: options.initial };
  const activeDetentSlot = { value: options.initial };
  const panSettled = { value: true };
  const haptics: number[] = [];
  const settled: number[] = [];
  const animations: Array<{ kind: 'spring' | 'timing'; target: number; duration?: number }> = [];

  const withSpring = (target: number) => {
    animations.push({ kind: 'spring', target });
    return target;
  };
  const withTiming = (target: number, config: { duration: number }) => {
    animations.push({ kind: 'timing', target, duration: config.duration });
    return target;
  };
  const Easing = {
    quad: (t: number) => t * t,
    out: (fn: (t: number) => number) => fn,
  };
  const triggerDetentHaptic = () => {
    haptics.push(activeDetentSlot.value);
  };
  const settleOnIndex = (target: number) => {
    settled.push(target);
  };
  const runOnJS = <T extends (...args: never[]) => unknown>(fn: T): T => fn;

  const compile = (hookName: string) => {
    const cb = extractGestureCallback(source, hookName);
    const transpiled = ts.transpileModule(
      `(${cb.params}) => { ${cb.body} }`,
      {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      },
    ).outputText;
    const factory = new Function(
      'continuousIndex',
      'committedIndex',
      'panStartIndex',
      'activeDetentSlot',
      'panSettled',
      'maxIndex',
      'CARD_STEP',
      'reduceMotion',
      'REDUCED_MOTION_DURATION_MS',
      'SPRING_CONFIG',
      'Easing',
      'withTiming',
      'withSpring',
      'runOnJS',
      'triggerDetentHaptic',
      'settleOnIndex',
      `return (${transpiled.replace(/;\s*$/, '')});`,
    );
    return factory(
      continuousIndex,
      committedIndex,
      panStartIndex,
      activeDetentSlot,
      panSettled,
      options.maxIndex,
      CARD_STEP,
      options.reduceMotion ?? false,
      150,
      { stiffness: 280, damping: 30, mass: 0.9, overshootClamping: true },
      Easing,
      withTiming,
      withSpring,
      runOnJS,
      triggerDetentHaptic,
      settleOnIndex,
    );
  };

  return {
    continuousIndex,
    committedIndex,
    panStartIndex,
    activeDetentSlot,
    panSettled,
    haptics,
    settled,
    animations,
    onBegin: compile('onBegin'),
    onStart: compile('onStart'),
    onUpdate: compile('onUpdate'),
    onEnd: compile('onEnd'),
    onFinalize: compile('onFinalize'),
  };
}

describe('手势取消保护接线与边界断言（P2-02）', () => {
  const sourcePath = resolve(__dirname, '../ArcCardDeckFanPicker.tsx');
  const source = readFileSync(sourcePath, 'utf8');

  it('声明 panSettled 与 committedIndex 并纳入 panGesture 的 useMemo 依赖数组', () => {
    expect(source).toContain('const panSettled = useSharedValue(true);');
    expect(source).toContain('const committedIndex = useSharedValue(initial);');
    const memoStart = source.indexOf('const panGesture = useMemo(');
    expect(memoStart).toBeGreaterThan(-1);
    const onFinalizeIdx = source.indexOf('.onFinalize(', memoStart);
    expect(onFinalizeIdx).toBeGreaterThan(memoStart);
    const depsMatch = source.slice(onFinalizeIdx).match(/\],\s*\);/);
    expect(depsMatch).not.toBeNull();
    const depsSlice = source.slice(onFinalizeIdx, onFinalizeIdx + (depsMatch?.index ?? 0));
    expect(depsSlice).toContain('panSettled');
    expect(depsSlice).toContain('committedIndex');
  });

  it('onEnd 校验 success 后再进入切卡结算，onFinalize 按 committedIndex 回弹且不震动', () => {
    const onStartCb = extractGestureCallback(source, 'onStart');
    expect(onStartCb.body).toContain('panSettled.value = false;');

    const onEndCb = extractGestureCallback(source, 'onEnd');
    expect(onEndCb.params).toContain('success');
    const guardIdx = onEndCb.body.indexOf('if (!success)');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(onEndCb.body.indexOf('panSettled.value = true;')).toBeGreaterThan(guardIdx);
    expect(onEndCb.body.indexOf('committedIndex.value = target;')).toBeGreaterThan(guardIdx);
    expect(onEndCb.body.indexOf('triggerDetentHaptic')).toBeGreaterThan(guardIdx);
    expect(onEndCb.body.indexOf('settleOnIndex')).toBeGreaterThan(guardIdx);

    const onFinalizeCb = extractGestureCallback(source, 'onFinalize');
    expect(onFinalizeCb.params).toContain('success');
    expect(onFinalizeCb.body).toContain('!success && !panSettled.value');
    expect(onFinalizeCb.body).toContain('panSettled.value = true;');
    expect(onFinalizeCb.body).toContain('Math.max(');
    expect(onFinalizeCb.body).toContain('Math.min(maxIndex, Math.round(committedIndex.value))');
    expect(onFinalizeCb.body).toContain('activeDetentSlot.value = restoreSlot;');
    expect(onFinalizeCb.body).not.toContain('panStartIndex');
    expect(onFinalizeCb.body).not.toContain('triggerDetentHaptic');
    expect(onFinalizeCb.body).not.toContain('settleOnIndex');
    expect(onFinalizeCb.body).not.toContain('Haptics');
  });

  it('激活后取消（含 onEnd(false)）：回弹至起点槽位，不触发 settleOnIndex 与落位震动', () => {
    const h = createGestureHarness(source, { initial: 1, maxIndex: 4 });
    h.onBegin();
    h.onStart();
    expect(h.panSettled.value).toBe(false);

    // 拖拽越过 1 -> 2 刻度边界，触发一次拖拽中的刻度震动。
    h.onUpdate({ translationX: -0.7 * CARD_STEP });
    expect(h.activeDetentSlot.value).toBe(2);
    expect(h.haptics).toHaveLength(1);

    // 系统中断：onEnd(event, false) 必须直接返回，不切卡、不震动。
    h.onEnd({ translationX: -0.7 * CARD_STEP, velocityX: -1200 }, false);
    expect(h.panSettled.value).toBe(false);
    expect(h.settled).toEqual([]);
    expect(h.animations).toEqual([]);
    expect(h.haptics).toHaveLength(1);

    // onFinalize(_event, false) 同步恢复槽位并弹簧回弹，不震动、不回调 settleOnIndex。
    h.onFinalize({}, false);
    expect(h.panSettled.value).toBe(true);
    expect(h.activeDetentSlot.value).toBe(1);
    expect(h.continuousIndex.value).toBe(1);
    expect(h.animations).toEqual([{ kind: 'spring', target: 1 }]);
    expect(h.settled).toEqual([]);
    expect(h.haptics).toHaveLength(1);

    // 重复调用 onFinalize 保持幂等。
    h.onFinalize({}, false);
    expect(h.animations).toHaveLength(1);
  });

  it('跳过 onEnd 直接 onFinalize(false) 时同样安全回弹', () => {
    const h = createGestureHarness(source, { initial: 2, maxIndex: 4 });
    h.onBegin();
    h.onStart();
    h.onUpdate({ translationX: 0.8 * CARD_STEP });
    h.onFinalize({}, false);

    expect(h.panSettled.value).toBe(true);
    expect(h.activeDetentSlot.value).toBe(2);
    expect(h.continuousIndex.value).toBe(2);
    expect(h.animations).toEqual([{ kind: 'spring', target: 2 }]);
    expect(h.settled).toEqual([]);
  });

  it('未激活手势（仅 onBegin -> onFinalize(false)）不干扰进行中的动画', () => {
    const h = createGestureHarness(source, { initial: 1.35, maxIndex: 4 });
    h.onBegin();
    h.onFinalize({}, false);

    expect(h.panSettled.value).toBe(true);
    expect(h.continuousIndex.value).toBe(1.35);
    expect(h.animations).toEqual([]);
    expect(h.settled).toEqual([]);
    expect(h.haptics).toEqual([]);
  });

  it('reduceMotion 为 true 时取消回弹走 withTiming', () => {
    const h = createGestureHarness(source, { initial: 2, maxIndex: 4, reduceMotion: true });
    h.onBegin();
    h.onStart();
    h.onUpdate({ translationX: -0.6 * CARD_STEP });
    h.onEnd({ translationX: -0.6 * CARD_STEP, velocityX: -400 }, false);
    h.onFinalize({}, false);

    expect(h.animations).toEqual([{ kind: 'timing', target: 2, duration: 150 }]);
    expect(h.activeDetentSlot.value).toBe(2);
    expect(h.settled).toEqual([]);
  });

  it('上一次切卡动画未完成（continuousIndex = 0.3，committedIndex = 1）时二次横拖取消回弹至 1', () => {
    const h = createGestureHarness(source, { initial: 0.3, committed: 1, maxIndex: 4 });
    h.onBegin();
    expect(h.panStartIndex.value).toBeCloseTo(0.3, 12);
    h.onStart();
    expect(h.panSettled.value).toBe(false);

    // 二次拖拽小幅移动后被系统取消：虽起拖瞬间连续值在 0.3，仍必须回弹至已提交槽位 1。
    h.onUpdate({ translationX: -0.1 * CARD_STEP });
    const hapticsBeforeCancel = h.haptics.length;
    h.onEnd({ translationX: -0.1 * CARD_STEP, velocityX: -300 }, false);
    h.onFinalize({}, false);

    expect(h.panSettled.value).toBe(true);
    expect(h.committedIndex.value).toBe(1);
    expect(h.continuousIndex.value).toBe(1);
    expect(h.activeDetentSlot.value).toBe(1);
    expect(h.animations).toEqual([{ kind: 'spring', target: 1 }]);
    expect(h.settled).toEqual([]);
    expect(h.haptics).toHaveLength(hapticsBeforeCancel);
  });

  it('取消回弹时对异常/半程 committedIndex 正确取整并钳制到 [0, maxIndex]', () => {
    const cases: Array<{ committed: number; maxIndex: number; expected: number }> = [
      { committed: 1.4, maxIndex: 4, expected: 1 },
      { committed: 1.6, maxIndex: 4, expected: 2 },
      { committed: -0.25, maxIndex: 4, expected: 0 },
      { committed: 4.25, maxIndex: 4, expected: 4 },
      { committed: 0.8, maxIndex: 0, expected: 0 },
      { committed: -0.2, maxIndex: 0, expected: 0 },
    ];
    for (const c of cases) {
      const h = createGestureHarness(source, {
        initial: c.committed,
        committed: c.committed,
        maxIndex: c.maxIndex,
      });
      h.onBegin();
      h.onStart();
      h.onFinalize({}, false);
      expect(h.activeDetentSlot.value).toBe(c.expected);
      expect(h.continuousIndex.value).toBe(c.expected);
      expect(Object.is(h.activeDetentSlot.value, -0)).toBe(false);
    }
  });

  it('正常完成手势（onEnd(true) -> onFinalize(true)）同步 committedIndex 且不被回弹覆盖', () => {
    const h = createGestureHarness(source, { initial: 1, maxIndex: 4 });
    h.onBegin();
    h.onStart();
    h.onEnd({ translationX: -0.3 * CARD_STEP, velocityX: -500 }, true);
    h.onFinalize({}, true);

    expect(h.panSettled.value).toBe(true);
    expect(h.committedIndex.value).toBe(2);
    expect(h.settled).toEqual([2]);
    expect(h.animations).toEqual([{ kind: 'spring', target: 2 }]);
    expect(h.continuousIndex.value).toBe(2);
    expect(h.activeDetentSlot.value).toBe(2);
    expect(h.haptics).toEqual([2]);

    // 紧接着动画未落位（模拟连续值停在 1.3）再次拖拽取消，应回弹到新提交的 2。
    h.continuousIndex.value = 1.3;
    h.onBegin();
    h.onStart();
    h.onFinalize({}, false);
    expect(h.continuousIndex.value).toBe(2);
    expect(h.activeDetentSlot.value).toBe(2);
    expect(h.settled).toEqual([2]);
  });
});
