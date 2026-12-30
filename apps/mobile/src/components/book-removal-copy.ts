/**
 * 书籍详情移除 / 删除二次确认文案（B01，零依赖纯函数，便于单测直接执行）。
 *
 * 由 DB 预览的 `mode` 与 `canRestoreBuiltinOffline` 三分流：
 * - `permanent`（纯本地内容书）：明确清除正文、进度与划线，历史打卡 / 对练 / 积分不受影响；
 * - `canRestoreBuiltinOffline`（可离线找回的内置书）：先收起而非删除，暂从书架、练习与金句本隐藏；
 *   历史打卡、练习记录与已获积分保留，随时可在书房底部或底栏加号里一键离线找回，不消耗流量；
 * - `remove_local`（题包 / 已升级的高版本内置书 / 书包）：只清本机正文与复用空间，保留已同步进度、
 *   划线与书院共享，以后重新下载即可恢复；
 * - 仅当 `sharedHighlightCount > 0` 时给出默认关闭的「同时取消书院共享」选项。
 */
import type { BookRemovalPreview } from '../library/types';

/** 详情页移除二次确认文案。 */
export interface BookRemovalConfirmCopy {
  readonly title: string;
  readonly body: string;
  /** 确认主键在非进行态的文案。 */
  readonly confirmLabel: string;
  /** 「同时取消书院共享」选项文案；没有共享划线时为 null（不渲染）。 */
  readonly sharedToggleLabel: string | null;
}

/** 按 DB 移除预览生成二次确认文案（纯函数）。 */
export function buildBookRemovalConfirmCopy(
  preview: BookRemovalPreview,
): BookRemovalConfirmCopy {
  const permanent = preview.mode === 'permanent';
  const normalizeCount = (value: number): number =>
    Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const highlightCount = normalizeCount(preview.highlightCount);
  const sharedCount = normalizeCount(preview.sharedHighlightCount);
  const sharedToggleLabel =
    sharedCount > 0
      ? `同时取消书院共享（共 ${sharedCount} 条，保留个人私人批注）`
      : null;
  if (permanent) {
    return {
      title: `永久删除《${preview.title}》？`,
      body: `将清除本书正文、阅读进度及 ${highlightCount} 条划线与想法，释放可复用空间。历史打卡、对练复盘与已获积分不受影响。`,
      confirmLabel: '永久删除',
      sharedToggleLabel,
    };
  }
  if (preview.canRestoreBuiltinOffline) {
    return {
      title: `先收起《${preview.title}》？`,
      body: '这本书是手机自带的内置书，收起后会暂从书架、练习与金句本隐藏。历史打卡、练习记录与已获积分都会保留，随时可在书房底部或底栏「+」里一键离线找回，不消耗流量。',
      confirmLabel: '先收起',
      sharedToggleLabel,
    };
  }
  return {
    title: `从本机移除《${preview.title}》？`,
    body: '将清空本机正文，释放可复用空间。本书会从书架、练习与金句本移除。已同步的阅读进度、划线与书院共享会保留，日后重新下载即可恢复。',
    confirmLabel: '从本机移除',
    sharedToggleLabel,
  };
}
