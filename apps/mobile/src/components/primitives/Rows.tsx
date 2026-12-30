/**
 * 行组件：StateRow（别名 ItemRow）——列表中的单行条目。
 *
 * 行高 52 起步，仍满足 48dp 触控热区；底部通栏 hairline 横跨整行（含 leading 下方）；
 * done 态只降色、严禁删除线；不允许右侧 chevron 箭头。
 *
 * 另提供 CheckSelectRow：整行可点的复选框行（外层单一 Pressable，右侧 CheckRing 纯展示）。
 */
import type { ReactElement, ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import type { PressableStateCallbackType, StyleProp, ViewStyle } from 'react-native';

import { SansText, SerifText, useTheme } from '../../theme';

import { CheckRing } from './Controls';
import { Hairline } from './Surfaces';

/** StateRow 的 props：leading 容器默认宽 46 居中，可放 DateTile / GlyphTile / CheckRing / Portrait。 */
export interface StateRowProps {
  readonly title: string;
  readonly meta?: string;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly done?: boolean;
  readonly onPress?: () => void;
  readonly showDivider?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  /** 左侧 leading 槽宽，默认 46；CheckRing 行传 28 收紧留白。 */
  readonly leadingWidth?: number;
}

/** 列表单行：leading 槽（默认 46 宽）+ 衬线标题（可带 meta）+ 可选 trailing + 通栏 hairline。 */
export function StateRow({
  title,
  meta,
  leading,
  trailing,
  done = false,
  onPress,
  showDivider = true,
  style,
  leadingWidth = 46,
}: StateRowProps): ReactElement {
  const { colors } = useTheme();
  const rowStyle: ViewStyle = {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  };
  const inner = (
    <>
      <View style={{ width: leadingWidth, alignItems: 'center' }}>
        {leading === undefined ? null : leading}
      </View>
      <View style={{ flex: 1 }}>
        <SerifText variant="name" numberOfLines={1} style={{ color: done ? colors.ink3 : colors.ink }}>
          {title}
        </SerifText>
        {meta === undefined ? null : (
          <SansText
            variant="meta"
            numberOfLines={1}
            style={{ marginTop: 3, color: done ? colors.ink3 : colors.ink2 }}
          >
            {meta}
          </SansText>
        )}
      </View>
      {trailing === undefined ? null : trailing}
    </>
  );
  return (
    <View style={style}>
      {onPress === undefined ? (
        <View style={rowStyle}>{inner}</View>
      ) : (
        <Pressable
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={title}
          style={({ pressed }: PressableStateCallbackType): StyleProp<ViewStyle> => [
            rowStyle,
            { opacity: pressed ? 0.7 : 1 },
          ]}
        >
          {inner}
        </Pressable>
      )}
      {showDivider ? <Hairline /> : null}
    </View>
  );
}

/** ItemRow 是 StateRow 的别名（历史命名兼容）。 */
export const ItemRow = StateRow;

/** CheckSelectRow 的 props：整行可点的复选框行（≥52dp），右侧勾环只做展示。 */
export interface CheckSelectRowProps {
  readonly title: string;
  readonly author?: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  /** 整行点击（含书名 / 作者文字区域）触发勾选切换。 */
  readonly onToggle: () => void;
  /** 无障碍朗读文案；缺省取书名。 */
  readonly accessibilityLabel?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * 整行可点的勾选行：外层单一 Pressable 占满整行（minHeight 52），
 * 左侧书名 + 可选作者，右侧纯展示 CheckRing 包在无障碍隐藏容器里，
 * 避免嵌套 Pressable 与读屏重复朗读。
 */
export function CheckSelectRow({
  title,
  author,
  checked,
  disabled = false,
  onToggle,
  accessibilityLabel,
  style,
}: CheckSelectRowProps): ReactElement {
  const { colors } = useTheme();
  const trimmedAuthor = typeof author === 'string' ? author.trim() : '';
  const label = accessibilityLabel ?? title;
  return (
    <Pressable
      onPress={onToggle}
      disabled={disabled}
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      style={({ pressed }: PressableStateCallbackType): StyleProp<ViewStyle> => [
        {
          minHeight: 52,
          flexDirection: 'row',
          alignItems: 'center',
          columnGap: 12,
          paddingVertical: 2,
          opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
        },
        style,
      ]}
    >
      <View style={{ flex: 1, minWidth: 0 }}>
        <SerifText variant="name" numberOfLines={1} style={{ color: colors.ink }}>
          {title}
        </SerifText>
        {trimmedAuthor.length > 0 ? (
          <SansText
            variant="caption"
            numberOfLines={1}
            style={{ marginTop: 2, color: colors.ink3 }}
          >
            {trimmedAuthor}
          </SansText>
        ) : null}
      </View>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <CheckRing checked={checked} accessibilityLabel={label} />
      </View>
    </Pressable>
  );
}
