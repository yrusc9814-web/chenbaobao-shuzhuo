/**
 * 已收起内置书的共享找回卡片（T-VAN-387 / T-VAN-387-B2）。
 *
 * 位置：书房底部与底栏加号抽屉复用同一张暖米水洼卡。
 * 语义：
 * - 展示可离线找回的内置书数量，不消耗流量；
 * - 1 本及以下保持简洁单键「一键找回」直达；
 * - 2 本及以上可展开勾选清单，按本勾选后「找回所选（N）」，也可「全部找回」；
 * - 勾选态自动与最新书目求交集，已不存在的包绝不带脏选提交；
 * - 找回进行中按钮禁用并显示忙碌文案，避免重复触发。
 *
 * 工艺红线：零阴影 / 渐变 / 模糊；可点键全部复用 primitives（不嵌套 Pressable）；
 * SerifText 不设字重；颜色只取主题；中文只用常见规范简体字。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { StyleSheet, View } from 'react-native';

import { SansText, SerifText, useTheme } from '../theme';
import type { ThemeColors } from '../theme';
import { CheckRing, Hairline, QuietCapsule, WashWell } from './primitives';

/** 可勾选找回的单本内置书条目。 */
export interface DismissedBuiltinBookItem {
  readonly packId: string;
  readonly title: string;
  readonly author?: string;
}

/** DismissedBuiltinBooksCard 的 props。 */
export interface DismissedBuiltinBooksCardProps {
  /** 可离线找回的内置书数量（非法值按 0 处理并禁用按钮）。 */
  readonly count: number;
  /** 找回请求进行中：按钮禁用并显示忙碌文案。 */
  readonly restoring?: boolean;
  /**
   * 点击找回：缺省（不传参或未传 `selectedPackIds`）恢复全部；
   * Batch 2 可传勾选的包列表按本恢复。
   */
  readonly onRestore?: (packIds?: readonly string[]) => void;
  /** Batch 2 预留：已勾选要找回的包列表（undefined 即全部）。 */
  readonly selectedPackIds?: readonly string[];
  /** 可勾选书目列表；至少 2 本时支持展开按本勾选，1 本及以下保持单键直达。 */
  readonly items?: readonly DismissedBuiltinBookItem[];
  /** 勾选清单展开 / 收起回调（抽屉据此抬升档位避免小屏遮挡）。 */
  readonly onExpandChange?: (expanded: boolean) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** 已收起内置书的共享找回卡片。 */
export function DismissedBuiltinBooksCard({
  count,
  restoring = false,
  onRestore,
  selectedPackIds,
  items,
  onExpandChange,
  style,
}: DismissedBuiltinBooksCardProps): ReactElement {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const safeTotal = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const safeItems = useMemo<readonly DismissedBuiltinBookItem[]>(
    () => (Array.isArray(items) ? items : []),
    [items],
  );
  const canPickByBook = safeItems.length >= 2;
  const singleItem = !canPickByBook && safeItems.length === 1 ? safeItems[0] : undefined;
  const singleItemAuthor =
    typeof singleItem?.author === 'string' ? singleItem.author.trim() : '';
  const availableIds = useMemo(
    () => new Set(safeItems.map((item) => item.packId)),
    [safeItems],
  );
  const [expanded, setExpanded] = useState(false);
  const [checkedPackIds, setCheckedPackIds] = useState<readonly string[]>(() =>
    selectedPackIds === undefined ? [] : [...selectedPackIds],
  );

  // 最新书目到达时与勾选态求交集：已不存在的包立即剔除，绝不带脏选去写库。
  useEffect(() => {
    setCheckedPackIds((previous) => {
      const next = previous.filter((packId) => availableIds.has(packId));
      return next.length === previous.length ? previous : next;
    });
  }, [availableIds]);

  // 书目不足 2 本时自动收起清单，并通知外层回落档位。
  useEffect(() => {
    if (!canPickByBook && expanded) {
      setExpanded(false);
      onExpandChange?.(false);
    }
  }, [canPickByBook, expanded, onExpandChange]);

  const handleToggleExpand = useCallback(() => {
    const next = !expanded;
    setExpanded(next);
    onExpandChange?.(next);
  }, [expanded, onExpandChange]);

  const handleToggleItem = useCallback((packId: string) => {
    setCheckedPackIds((previous) =>
      previous.includes(packId)
        ? previous.filter((id) => id !== packId)
        : [...previous, packId],
    );
  }, []);

  const selectedForRestore = useMemo(
    () => checkedPackIds.filter((packId) => availableIds.has(packId)),
    [availableIds, checkedPackIds],
  );
  const actionDisabled = restoring || safeTotal === 0 || onRestore === undefined;

  return (
    <WashWell style={[styles.well, style]}>
      <SerifText variant="sectionHead" style={styles.title}>
        找回已收起的内置书
      </SerifText>
      <SansText variant="meta" style={styles.meta}>
        {`共 ${safeTotal} 本可离线找回，不消耗流量`}
      </SansText>
      {!canPickByBook ? (
        <>
          {singleItem !== undefined ? (
            <View style={styles.singleItem}>
              <SerifText variant="name" numberOfLines={1} style={styles.itemTitle}>
                {singleItem.title}
              </SerifText>
              {singleItemAuthor.length > 0 ? (
                <SansText variant="caption" numberOfLines={1} style={styles.itemAuthor}>
                  {singleItemAuthor}
                </SansText>
              ) : null}
            </View>
          ) : null}
          <QuietCapsule
            size="small"
            label={restoring ? '正在找回…' : '一键找回'}
            onPress={() => {
              if (restoring) return;
              onRestore?.(selectedPackIds);
            }}
            disabled={restoring || safeTotal === 0 || onRestore === undefined}
            accessibilityLabel={restoring ? '正在找回内置书' : '一键找回已收起的内置书'}
            style={[styles.action, styles.wellCapsule]}
          />
        </>
      ) : (
        <>
          <QuietCapsule
            size="small"
            label={expanded ? '收起书单' : '按本勾选'}
            onPress={handleToggleExpand}
            disabled={restoring || safeTotal === 0}
            accessibilityLabel={expanded ? '收起书目勾选清单' : '展开书目勾选清单'}
            style={[styles.multiActionKey, styles.wellCapsule]}
          />
          {expanded ? (
            <View style={styles.itemList}>
              <Hairline style={styles.itemHairline} />
              {safeItems.map((item) => {
                const checked = selectedForRestore.includes(item.packId);
                const trimmedAuthor =
                  typeof item.author === 'string' ? item.author.trim() : '';
                return (
                  <View key={item.packId}>
                    <View style={styles.itemRow}>
                      <View style={styles.itemBody}>
                        <SerifText
                          variant="name"
                          numberOfLines={1}
                          style={styles.itemTitle}
                        >
                          {item.title}
                        </SerifText>
                        {trimmedAuthor.length > 0 ? (
                          <SansText
                            variant="caption"
                            numberOfLines={1}
                            style={styles.itemAuthor}
                          >
                            {trimmedAuthor}
                          </SansText>
                        ) : null}
                      </View>
                      <CheckRing
                        checked={checked}
                        onPress={() => {
                          handleToggleItem(item.packId);
                        }}
                        disabled={restoring}
                        accessibilityLabel={
                          checked
                            ? `取消选择《${item.title}》`
                            : `选择《${item.title}》`
                        }
                      />
                    </View>
                    <Hairline style={styles.itemHairline} />
                  </View>
                );
              })}
            </View>
          ) : null}
          <View style={styles.multiActions}>
            <QuietCapsule
              size="small"
              label={
                restoring ? '正在找回…' : `找回所选（${selectedForRestore.length}）`
              }
              onPress={() => {
                if (restoring) return;
                if (selectedForRestore.length === 0) return;
                onRestore?.(selectedForRestore);
              }}
              disabled={actionDisabled || selectedForRestore.length === 0}
              accessibilityLabel={
                restoring
                  ? '正在找回内置书'
                  : `找回所选 ${selectedForRestore.length} 本内置书`
              }
              style={[styles.multiActionKey, styles.wellCapsule]}
            />
            <QuietCapsule
              size="small"
              label={restoring ? '正在找回…' : '全部找回'}
              onPress={() => {
                if (restoring) return;
                onRestore?.();
              }}
              disabled={actionDisabled}
              accessibilityLabel={
                restoring ? '正在找回内置书' : '全部找回已收起的内置书'
              }
              style={[styles.multiActionKey, styles.wellCapsule]}
            />
          </View>
        </>
      )}
    </WashWell>
  );
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    well: {
      paddingHorizontal: 16,
      paddingVertical: 14,
    },
    title: {
      color: colors.ink,
    },
    meta: {
      marginTop: 4,
      color: colors.ink2,
    },
    action: {
      minHeight: 48,
      alignSelf: 'flex-start',
      marginTop: 12,
    },
    singleItem: {
      marginTop: 10,
    },
    multiActionKey: {
      minHeight: 48,
      alignSelf: 'flex-start',
      marginTop: 8,
    },
    multiActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      columnGap: 10,
    },
    itemList: {
      marginTop: 4,
    },
    itemHairline: {
      marginVertical: 2,
    },
    itemRow: {
      minHeight: 48,
      flexDirection: 'row',
      alignItems: 'center',
      columnGap: 12,
      paddingVertical: 2,
    },
    itemBody: {
      flex: 1,
      minWidth: 0,
    },
    itemTitle: {
      color: colors.ink,
    },
    itemAuthor: {
      marginTop: 2,
      color: colors.ink3,
    },
    wellCapsule: {
      backgroundColor: colors.sheet,
      borderWidth: 1,
      borderColor: colors.hairline,
    },
  });
}
