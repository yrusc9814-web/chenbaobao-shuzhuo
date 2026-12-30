/**
 * 翻页阅读器首次操作指引状态机（M04，零依赖纯函数，便于单测）。
 *
 * 四态：
 * - `unknown`：尚未完成已看标记检查（不渲染，避免老用户首帧闪现）；
 * - `pending`：已确认未看过，但正文此刻被遮挡（面板 / 设置页 / 后台）→ 不渲染、
 *   不启动 3.5s 计时、不写已看标记；
 * - `visible`：正在展示并计时；
 * - `hidden`：已看过 / 已消退。
 *
 * 红线：只有真正处于 `visible` 态后，打开面板 / 呼出顶栏 / 真实翻页 / 3.5s 到期
 * 才转 `hidden` 并写 `markReaderPagedGuideSeen`；未真正展示过绝不写已看标记。
 */

/** 翻页首次指引四态。 */
export type PagedGuideState = 'unknown' | 'pending' | 'visible' | 'hidden';

/**
 * 正文此刻是否处于「无遮挡可由用户直接看到」的状态。
 *
 * `pagedReady` 缺省为 true（兼容既有调用）；分页首帧尚在「正在排版…」或
 * 测量重映射尚无可见快照时传 false，维持 pending：不渲染、不启动 3.5s 计时，
 * 就绪后立即进入 visible。
 */
export function canShowPagedGuide(input: {
  readonly isPreview: boolean;
  readonly isPaged: boolean;
  readonly panelOpen: boolean;
  readonly paused: boolean;
  readonly appActive: boolean;
  readonly pagedReady?: boolean;
}): boolean {
  return (
    !input.isPreview &&
    input.isPaged &&
    !input.panelOpen &&
    !input.paused &&
    input.appActive &&
    input.pagedReady !== false
  );
}

/**
 * 数据库已看标记检查完成后的状态：
 * - 已看过 / 本会话已消退 → hidden；
 * - 未看过但正文被遮挡 → pending（不渲染、不计时、不写标记）；
 * - 未看过且正文可见 → visible。
 */
export function resolvePagedGuideAfterSeenCheck(input: {
  readonly seen: boolean;
  readonly dismissed: boolean;
  readonly canShow: boolean;
}): 'hidden' | 'pending' | 'visible' {
  if (input.seen || input.dismissed) {
    return 'hidden';
  }
  return input.canShow ? 'visible' : 'pending';
}

/** 遮挡状态变化：只有 pending 在正文重新完全可见时转 visible，其余保持原态。 */
export function resolvePagedGuideVisibility(input: {
  readonly state: PagedGuideState;
  readonly canShow: boolean;
}): PagedGuideState {
  if (input.state !== 'pending') {
    return input.state;
  }
  return input.canShow ? 'visible' : 'pending';
}

/** 分页页信息最小快照（用于区分真实翻页与排版重映射）。 */
export interface PagedPageAnchorSnapshot {
  readonly chapterSlot: number;
  readonly pageIndex: number;
  readonly localCharOffset: number;
  readonly paragraphIndex: number;
}

/**
 * 区分分页 `onPageChanged` 的来源：
 * - 首次上报（previous 为 null）→ unchanged（不消费指引）；
 * - 位置不变 → unchanged；
 * - 位置变化且处于重排 / 锚点同步窗口 → navigation_sync（字体加载、字号重排、
 *   切模式锚点对齐触发的重映射，绝不提前消费指引）；
 * - 其余变化 → turn（真实翻页）。
 */
export function classifyPagedPageChange(input: {
  readonly previous: PagedPageAnchorSnapshot | null;
  readonly current: PagedPageAnchorSnapshot;
  readonly navigationSyncPending: boolean;
}): 'unchanged' | 'navigation_sync' | 'turn' {
  if (input.previous === null) {
    return 'unchanged';
  }
  const changed =
    input.previous.chapterSlot !== input.current.chapterSlot ||
    input.previous.pageIndex !== input.current.pageIndex ||
    input.previous.localCharOffset !== input.current.localCharOffset ||
    input.previous.paragraphIndex !== input.current.paragraphIndex;
  if (!changed) {
    return 'unchanged';
  }
  return input.navigationSyncPending ? 'navigation_sync' : 'turn';
}

/**
 * 消退判定：只有 visible 态才转 hidden 并允许写已看标记；
 * pending / unknown / hidden 绝不写标记。
 */
export function resolvePagedGuideDismiss(state: PagedGuideState): {
  readonly state: PagedGuideState;
  readonly markSeen: boolean;
} {
  if (state !== 'visible') {
    return { state, markSeen: false };
  }
  return { state: 'hidden', markSeen: true };
}
