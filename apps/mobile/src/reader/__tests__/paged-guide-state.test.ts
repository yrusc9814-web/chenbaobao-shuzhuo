/**
 * M04：翻页阅读器首次操作指引四态状态机与计时器行为单测（零依赖纯函数，不加载 React / RN）。
 *
 * 覆盖：
 * 1. 遮挡期间（Aa 面板内切分页停留 5 秒）保持 pending：不展示、不计时、不写已看标记；
 * 2. 关闭遮挡后完整展示 3.5 秒才自动消退并写标记；
 * 3. 字体加载 / 字号重排 / 切模式锚点对齐触发的页信息同步绝不误消指引；
 * 4. 真实翻页 / 呼出顶栏 / 打开面板只在 visible 态才消退并写标记。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  canShowPagedGuide,
  classifyPagedPageChange,
  resolvePagedGuideAfterSeenCheck,
  resolvePagedGuideDismiss,
  resolvePagedGuideVisibility,
  type PagedGuideState,
  type PagedPageAnchorSnapshot,
} from '../paged-guide-state';

const GUIDE_MS = 3500;

describe('M04 paged-guide-state 纯函数', () => {
  it('已看 / 已消退直接 hidden；未看过但被遮挡先 pending；完全可见才 visible', () => {
    expect(
      resolvePagedGuideAfterSeenCheck({ seen: true, dismissed: false, canShow: true }),
    ).toBe('hidden');
    expect(
      resolvePagedGuideAfterSeenCheck({ seen: false, dismissed: true, canShow: true }),
    ).toBe('hidden');
    expect(
      resolvePagedGuideAfterSeenCheck({ seen: false, dismissed: false, canShow: false }),
    ).toBe('pending');
    expect(
      resolvePagedGuideAfterSeenCheck({ seen: false, dismissed: false, canShow: true }),
    ).toBe('visible');
  });

  it('canShowPagedGuide：查阅 / 非分页 / 面板 / 暂停 / 后台 / 排版中任一成立都不展示', () => {
    const base = {
      isPreview: false,
      isPaged: true,
      panelOpen: false,
      paused: false,
      appActive: true,
    };
    expect(canShowPagedGuide(base)).toBe(true);
    // 缺省 pagedReady 等价 true（向后兼容既有调用）。
    expect(canShowPagedGuide({ ...base, pagedReady: true })).toBe(true);
    expect(canShowPagedGuide({ ...base, pagedReady: false })).toBe(false);
    expect(canShowPagedGuide({ ...base, isPreview: true })).toBe(false);
    expect(canShowPagedGuide({ ...base, isPaged: false })).toBe(false);
    expect(canShowPagedGuide({ ...base, panelOpen: true })).toBe(false);
    expect(canShowPagedGuide({ ...base, paused: true })).toBe(false);
    expect(canShowPagedGuide({ ...base, appActive: false })).toBe(false);
  });

  it('pending 仅在正文重新完全可见时转 visible，其余状态保持', () => {
    expect(resolvePagedGuideVisibility({ state: 'pending', canShow: false })).toBe('pending');
    expect(resolvePagedGuideVisibility({ state: 'pending', canShow: true })).toBe('visible');
    expect(resolvePagedGuideVisibility({ state: 'visible', canShow: false })).toBe('visible');
    expect(resolvePagedGuideVisibility({ state: 'hidden', canShow: true })).toBe('hidden');
    expect(resolvePagedGuideVisibility({ state: 'unknown', canShow: true })).toBe('unknown');
  });

  it('只有 visible 态消退才写已看标记；pending / unknown / hidden 绝不写', () => {
    expect(resolvePagedGuideDismiss('visible')).toEqual({ state: 'hidden', markSeen: true });
    expect(resolvePagedGuideDismiss('pending')).toEqual({ state: 'pending', markSeen: false });
    expect(resolvePagedGuideDismiss('unknown')).toEqual({ state: 'unknown', markSeen: false });
    expect(resolvePagedGuideDismiss('hidden')).toEqual({ state: 'hidden', markSeen: false });
  });

  it('页信息分类：首次上报 / 无变化 = unchanged；重排同步 = navigation_sync；其余 = turn', () => {
    const current: PagedPageAnchorSnapshot = {
      chapterSlot: 0,
      pageIndex: 2,
      localCharOffset: 40,
      paragraphIndex: 3,
    };
    expect(
      classifyPagedPageChange({ previous: null, current, navigationSyncPending: false }),
    ).toBe('unchanged');
    expect(
      classifyPagedPageChange({ previous: current, current, navigationSyncPending: false }),
    ).toBe('unchanged');
    const reflowed: PagedPageAnchorSnapshot = { ...current, pageIndex: 3, localCharOffset: 80 };
    expect(
      classifyPagedPageChange({
        previous: current,
        current: reflowed,
        navigationSyncPending: true,
      }),
    ).toBe('navigation_sync');
    expect(
      classifyPagedPageChange({
        previous: current,
        current: reflowed,
        navigationSyncPending: false,
      }),
    ).toBe('turn');
  });
});

describe('M04 状态机 + 3.5 秒计时器行为', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 模拟组件内的最小状态机 / 计时器驱动（与 BookReaderOverlay 使用同一组纯函数）。 */
  function createGuideDriver() {
    let state: PagedGuideState = 'unknown';
    let markSeenCount = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let remainingMs = GUIDE_MS;
    let startedAt: number | null = null;

    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (startedAt !== null) {
        remainingMs = Math.max(0, remainingMs - (Date.now() - startedAt));
        startedAt = null;
      }
    };

    const startTimerIfVisible = (): void => {
      if (state !== 'visible' || timer !== null) {
        return;
      }
      startedAt = Date.now();
      timer = setTimeout(() => {
        timer = null;
        startedAt = null;
        remainingMs = 0;
        dismiss();
      }, remainingMs);
    };

    const dismiss = (): void => {
      const transition = resolvePagedGuideDismiss(state);
      if (transition.markSeen) {
        markSeenCount += 1;
        clearTimer();
      }
      state = transition.state;
    };

    return {
      checkSeen(input: { seen: boolean; dismissed: boolean; canShow: boolean }) {
        state = resolvePagedGuideAfterSeenCheck(input);
        startTimerIfVisible();
      },
      visibilityChanged(canShow: boolean) {
        const next = resolvePagedGuideVisibility({ state, canShow });
        if (next === 'visible' && state !== 'visible') {
          remainingMs = GUIDE_MS;
        }
        state = next;
        startTimerIfVisible();
      },
      pauseClock() {
        clearTimer();
      },
      resumeClock() {
        startTimerIfVisible();
      },
      /**
       * 页信息变化仅做分类，不再消费指引（M04-R2：测量重排 / 部分→完整测量重映射
       * 产生的页信息变化绝不误消；只有真实用户翻页 onUserTurn 才调用 dismiss）。
       */
      pageChanged(
        previous: PagedPageAnchorSnapshot | null,
        current: PagedPageAnchorSnapshot,
        navigationSyncPending: boolean,
      ) {
        return classifyPagedPageChange({ previous, current, navigationSyncPending });
      },
      userTurn() {
        dismiss();
      },
      openPanelOrChrome() {
        dismiss();
      },
      state: () => state,
      markSeenCount: () => markSeenCount,
    };
  }

  it('Aa 内切分页停留 5 秒后关闭 Aa：pending 期间不展示不计时不写标记，关闭后完整展示 3.5 秒', () => {
    vi.useFakeTimers();
    const driver = createGuideDriver();
    // 打开 Aa（panel !== none）后切到分页模式：seen=false 但正文被遮挡 → pending。
    driver.checkSeen({
      seen: false,
      dismissed: false,
      canShow: canShowPagedGuide({
        isPreview: false,
        isPaged: true,
        panelOpen: true,
        paused: false,
        appActive: true,
      }),
    });
    expect(driver.state()).toBe('pending');

    // 停留 5 秒：不展示、不计时、不写已看标记。
    vi.advanceTimersByTime(5000);
    expect(driver.state()).toBe('pending');
    expect(driver.markSeenCount()).toBe(0);

    // 关闭 Aa：正文完全可见 → visible，开始完整 3.5 秒计时。
    driver.visibilityChanged(
      canShowPagedGuide({
        isPreview: false,
        isPaged: true,
        panelOpen: false,
        paused: false,
        appActive: true,
      }),
    );
    expect(driver.state()).toBe('visible');
    vi.advanceTimersByTime(GUIDE_MS - 1);
    expect(driver.state()).toBe('visible');
    expect(driver.markSeenCount()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(driver.state()).toBe('hidden');
    expect(driver.markSeenCount()).toBe(1);
  });

  it('M04-R2 重排不误消：部分测量→完整测量重映射即使页码变化也不消费指引，仅真实翻页 onUserTurn 消费', () => {
    vi.useFakeTimers();
    const driver = createGuideDriver();
    driver.checkSeen({ seen: false, dismissed: false, canShow: true });
    expect(driver.state()).toBe('visible');

    // 部分测量：页数偏少，页首切片坐标尚未收敛。
    const partial: PagedPageAnchorSnapshot = {
      chapterSlot: 0,
      pageIndex: 1,
      localCharOffset: 40,
      paragraphIndex: 2,
    };
    expect(driver.pageChanged(null, partial, false)).toBe('unchanged');

    // 完整测量到达：同一段被重映射到新页码 / 新偏移（render 期未走 onUserTurn）→ 不消退。
    const complete: PagedPageAnchorSnapshot = {
      chapterSlot: 0,
      pageIndex: 2,
      localCharOffset: 12,
      paragraphIndex: 2,
    };
    expect(driver.pageChanged(partial, complete, false)).toBe('turn');
    expect(driver.state()).toBe('visible');
    expect(driver.markSeenCount()).toBe(0);

    // 字号 / 字体重排的 navigation sync 同样不消退。
    const reflowed: PagedPageAnchorSnapshot = { ...complete, pageIndex: 3, localCharOffset: 0 };
    expect(driver.pageChanged(complete, reflowed, true)).toBe('navigation_sync');
    expect(driver.state()).toBe('visible');
    expect(driver.markSeenCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(driver.state()).toBe('visible');

    // 真实用户翻页（onUserTurn）→ 立即消退并写已看标记。
    driver.userTurn();
    expect(driver.state()).toBe('hidden');
    expect(driver.markSeenCount()).toBe(1);
  });

  it('M04-R2 排版中不计时：pagedReady=false 维持 pending 不启动计时，就绪后完整展示 3.5 秒', () => {
    vi.useFakeTimers();
    const driver = createGuideDriver();
    const base = {
      isPreview: false,
      isPaged: true,
      panelOpen: false,
      paused: false,
      appActive: true,
    };
    // 首次进入分页，视口尚在「正在排版…」→ pending。
    driver.checkSeen({
      seen: false,
      dismissed: false,
      canShow: canShowPagedGuide({ ...base, pagedReady: false }),
    });
    expect(driver.state()).toBe('pending');
    vi.advanceTimersByTime(5000);
    expect(driver.state()).toBe('pending');
    expect(driver.markSeenCount()).toBe(0);

    // 可见快照就绪：立即转 visible 并完整计时 3.5 秒。
    driver.visibilityChanged(canShowPagedGuide({ ...base, pagedReady: true }));
    expect(driver.state()).toBe('visible');
    vi.advanceTimersByTime(GUIDE_MS - 1);
    expect(driver.state()).toBe('visible');
    expect(driver.markSeenCount()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(driver.state()).toBe('hidden');
    expect(driver.markSeenCount()).toBe(1);
  });

  it('pending 期间打开面板 / 呼出顶栏 / 真实翻页 / 计时到期都不写已看标记', () => {
    vi.useFakeTimers();
    const driver = createGuideDriver();
    driver.checkSeen({ seen: false, dismissed: false, canShow: false });
    expect(driver.state()).toBe('pending');
    driver.openPanelOrChrome();
    expect(driver.state()).toBe('pending');
    expect(driver.markSeenCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(driver.state()).toBe('pending');
    expect(driver.markSeenCount()).toBe(0);

    driver.userTurn();
    expect(driver.state()).toBe('pending');
    expect(driver.markSeenCount()).toBe(0);
  });

  it('暂停遮罩期间暂停计时，恢复后按剩余时长继续', () => {
    vi.useFakeTimers();
    const driver = createGuideDriver();
    driver.checkSeen({ seen: false, dismissed: false, canShow: true });
    vi.advanceTimersByTime(1000);
    driver.pauseClock();
    vi.advanceTimersByTime(10_000);
    expect(driver.state()).toBe('visible');
    driver.resumeClock();
    vi.advanceTimersByTime(2499);
    expect(driver.state()).toBe('visible');
    vi.advanceTimersByTime(1);
    expect(driver.state()).toBe('hidden');
    expect(driver.markSeenCount()).toBe(1);
  });
});
