/**
 * 训练场选书抽屉（VAN-324）：居中纸面小抽屉，竖排手册式选书。
 *
 * 交互约定：
 * - 承载在透明无动画的 `Modal` 里，遮罩与抽屉外框由同一个 `progress` 驱动
 *   （遮罩 `opacity 0 -> 0.48`，外框 `opacity 0 -> 1`、`scale 0.96 -> 1`，160ms）；
 * - 关闭时 140ms 平滑收起，动画结束后才卸载 `Modal`；系统 / 展台「减弱动态」
 *   时跳过过渡，直接显示或卸载；
 * - 首行固定「全部藏书」快捷归位项，其后每本书一行，逐行阶梯入场（间隔 28ms、
 *   最多叠加 7 档，每行 170ms）；
 * - 点击某行先给轻触反馈再回调 `onSelect`；遮罩、右上关闭键与 Android 物理
 *   返回键都走 `onClose`。
 *
 * 视觉红线：零渐变、零模糊、零投影；纸面只用 `colors.sheet` + `colors.hairline`
 * 描边，选中勾环复用 `CheckRing`（`colors.done` 实心圆 + 白勾）；颜色只取 `../theme`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import {
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import type { KeyboardEvent } from 'react-native';
import { Search, X } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';

import { CheckRing, Hairline } from '../components';
import { resolveRemainingKeyboardInset } from '../components/keyboard-avoid-logic';
import { useEffectiveReducedMotion } from '../components/motion';
import { radii, SansText, SerifText, useTheme, type ThemeColors } from '../theme';

/** 选书抽屉的 props。 */
export interface PracticeBookPickerDrawerProps {
  readonly visible: boolean;
  readonly books: readonly {
    readonly bookId: string;
    readonly title: string;
    readonly author?: string;
  }[];
  readonly selectedBookId: string | null;
  readonly onSelect: (bookId: string | null) => void;
  readonly onClose: () => void;
}

/** 选书抽屉里的轻量书名 / 作者过滤。 */
function filterPickerBooks<
  T extends { readonly title: string; readonly author?: string },
>(books: readonly T[], query: string): readonly T[] {
  const trimmed = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (trimmed.length === 0) {
    return books;
  }
  return books.filter((book) => {
    if (book.title.toLowerCase().includes(trimmed)) {
      return true;
    }
    return typeof book.author === 'string' && book.author.toLowerCase().includes(trimmed);
  });
}

/**
 * 居中纸面选书抽屉：遮罩与纸面小抽屉同步淡入 / 收起，书目竖排阶梯入场。
 */
export function PracticeBookPickerDrawer({
  visible,
  books,
  selectedBookId,
  onSelect,
  onClose,
}: PracticeBookPickerDrawerProps): ReactElement {
  const { colors } = useTheme();
  const styles = useMemo(() => getThemedStyles(colors), [colors]);
  const reduceMotion = useEffectiveReducedMotion();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  // 进入动画开始即挂载 Modal；关闭动画 140ms 结束后才卸载。
  const [modalVisible, setModalVisible] = useState(visible);
  // 每次打开递增：驱动阶梯行重新挂载，重放入场动画。
  const [openGeneration, setOpenGeneration] = useState(0);
  const [query, setQuery] = useState('');
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  /** Modal 根视图实测高度：用于扣除 Android 原生已缩高的部分，避免双重键盘避让。 */
  const [modalViewportHeight, setModalViewportHeight] = useState(0);
  const progress = useSharedValue(0);
  const visibleRef = useRef(visible);
  const wasVisibleRef = useRef(false);

  // 关闭 / 重开时清空搜索词，避免下次打开残留过滤条件。
  useEffect(() => {
    setQuery('');
  }, [visible]);

  // 温和键盘避让：仅在 Modal 可见期间监听键盘高度；隐藏后立即清零并注销监听。
  useEffect(() => {
    if (!modalVisible) {
      setKeyboardHeight((previous) => (previous === 0 ? previous : 0));
      return undefined;
    }
    const handleShow = (event: KeyboardEvent): void => {
      const height = event.endCoordinates?.height ?? 0;
      setKeyboardHeight(Number.isFinite(height) && height > 0 ? Math.round(height) : 0);
    };
    const handleHide = (): void => {
      setKeyboardHeight(0);
    };
    const showWill = Keyboard.addListener('keyboardWillShow', handleShow);
    const showDid = Keyboard.addListener('keyboardDidShow', handleShow);
    const hideWill = Keyboard.addListener('keyboardWillHide', handleHide);
    const hideDid = Keyboard.addListener('keyboardDidHide', handleHide);
    return () => {
      showWill.remove();
      showDid.remove();
      hideWill.remove();
      hideDid.remove();
    };
  }, [modalVisible]);

  /** 关闭动画自然结束后再卸载 Modal；若期间已重新打开则保持挂载。 */
  const finishClose = useCallback(() => {
    if (!visibleRef.current) {
      setModalVisible(false);
    }
  }, []);

  useEffect(() => {
    visibleRef.current = visible;
    if (visible) {
      setModalVisible(true);
      setOpenGeneration((generation) => generation + 1);
      wasVisibleRef.current = true;
      if (reduceMotion) {
        progress.value = 1;
      } else {
        progress.value = withTiming(1, {
          duration: 160,
          easing: Easing.out(Easing.cubic),
        });
      }
      return;
    }
    // 初始挂载 visible=false（或连续 false）不触发关闭动画。
    if (!wasVisibleRef.current) {
      return;
    }
    wasVisibleRef.current = false;
    if (reduceMotion) {
      progress.value = 0;
      setModalVisible(false);
      return;
    }
    progress.value = withTiming(
      0,
      { duration: 140, easing: Easing.in(Easing.cubic) },
      (finished) => {
        'worklet';
        if (finished) {
          runOnJS(finishClose)();
        }
      },
    );
  }, [finishClose, progress, reduceMotion, visible]);

  const handleRequestClose = useCallback(() => {
    onClose();
  }, [onClose]);

  // 抽屉本体空白处拦住触摸，避免点击内容区误穿透到下层遮罩而关闭。
  const blockBackgroundPress = useCallback(() => true, []);

  const handlePick = useCallback(
    (bookId: string | null) => {
      onSelect(bookId);
    },
    [onSelect],
  );

  const maskStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
  }));

  const cardStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ scale: 0.96 + progress.value * 0.04 }],
  }));

  const showSearch = books.length >= 6;
  const trimmedQuery = query.trim();
  const isFiltering = trimmedQuery.length > 0;
  const filteredBooks = useMemo(
    () => (showSearch ? filterPickerBooks(books, query) : books),
    [books, query, showSearch],
  );
  // N05：扣除 Android Modal 原生已缩高的视口部分，只补剩余遮挡，绝不双重上移。
  const remainingKeyboardInset = resolveRemainingKeyboardInset({
    keyboardHeight,
    windowHeight,
    modalViewportHeight: modalViewportHeight > 0 ? modalViewportHeight : windowHeight,
  });
  const drawerMaxHeight = Math.max(
    180,
    Math.min(
      Math.round(windowHeight * 0.52),
      windowHeight - insets.top - insets.bottom - 32 - remainingKeyboardInset,
    ),
  );

  return (
    <Modal
      transparent
      animationType="none"
      statusBarTranslucent
      visible={modalVisible}
      onRequestClose={handleRequestClose}
    >
      <View
        style={[
          styles.modalRoot,
          {
            paddingTop: insets.top + 16,
            paddingBottom: insets.bottom + 16,
            paddingHorizontal: 16,
          },
        ]}
        onLayout={(event) => {
          const nextHeight = Math.round(event.nativeEvent.layout.height);
          setModalViewportHeight((previous) => (previous === nextHeight ? previous : nextHeight));
        }}
      >
        {/* 遮罩：按主题遮罩色淡入；点空白处关闭。 */}
        <Animated.View style={[StyleSheet.absoluteFill, styles.mask, maskStyle]}>
          <Pressable
            onPress={handleRequestClose}
            accessibilityRole="button"
            accessibilityLabel="关闭选择藏书"
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>

        {/* 抽屉本体：纸面 + 细描边，圆角裁切，超出高度由内部 ScrollView 滚动。 */}
        <Animated.View
          style={[
            styles.drawerCard,
            { maxHeight: drawerMaxHeight, marginBottom: remainingKeyboardInset },
            cardStyle,
          ]}
          onStartShouldSetResponder={blockBackgroundPress}
        >
          <View style={styles.drawerHeader}>
            <SerifText variant="sectionHead" style={styles.drawerTitle}>
              选择藏书
            </SerifText>
            <View style={styles.headerTrailing}>
              <SansText variant="caption" style={styles.countText}>
                {`共 ${books.length} 本`}
              </SansText>
              <Pressable
                onPress={handleRequestClose}
                accessibilityRole="button"
                accessibilityLabel="关闭选择藏书"
                hitSlop={8}
                style={({ pressed }) => [styles.closeKey, pressed ? styles.pressed : null]}
              >
                <X size={16} strokeWidth={1.8} color={colors.ink3} />
              </Pressable>
            </View>
          </View>
          <Hairline />

          {showSearch ? (
            <View style={styles.searchRow}>
              <Search size={16} strokeWidth={1.8} color={colors.ink3} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="搜索书名或作者"
                placeholderTextColor={colors.ink3}
                accessibilityLabel="搜索书名或作者"
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                maxFontSizeMultiplier={1}
                style={styles.searchInput}
              />
              {query.length > 0 ? (
                <Pressable
                  onPress={() => {
                    setQuery('');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="清空搜索"
                  hitSlop={8}
                  style={({ pressed }) => [styles.searchClearKey, pressed ? styles.pressed : null]}
                >
                  <X size={16} strokeWidth={1.8} color={colors.ink3} />
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <ScrollView
            style={styles.list}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            <AnimatedBookRow
              key={`${openGeneration}-all-books`}
              index={0}
              title="全部藏书"
              selected={selectedBookId === null}
              skipEntranceDelay={isFiltering}
              onPick={() => {
                handlePick(null);
              }}
            />
            {isFiltering && filteredBooks.length === 0 ? (
              <SansText variant="meta" style={styles.searchEmpty}>
                没有找到匹配的藏书，换个书名或作者试试
              </SansText>
            ) : (
              filteredBooks.map((book, index) => (
                <AnimatedBookRow
                  key={`${openGeneration}-${book.bookId}`}
                  index={index + 1}
                  title={book.title}
                  author={book.author}
                  selected={selectedBookId === book.bookId}
                  skipEntranceDelay={isFiltering}
                  onPick={() => {
                    handlePick(book.bookId);
                  }}
                />
              ))
            )}
          </ScrollView>
        </Animated.View>
      </View>
    </Modal>
  );
}

/** 单行书目：逐行阶梯入场（opacity 0->1、translateY 10->0），末位为选中勾环或等宽占位。 */
function AnimatedBookRow({
  index,
  title,
  author,
  selected,
  skipEntranceDelay = false,
  onPick,
}: {
  readonly index: number;
  readonly title: string;
  readonly author?: string;
  readonly selected: boolean;
  readonly skipEntranceDelay?: boolean;
  readonly onPick: () => void;
}): ReactElement {
  const { colors } = useTheme();
  const styles = useMemo(() => getThemedStyles(colors), [colors]);
  const reduceMotion = useEffectiveReducedMotion();
  const rowProgress = useSharedValue(reduceMotion || skipEntranceDelay ? 1 : 0);

  useEffect(() => {
    if (reduceMotion || skipEntranceDelay) {
      rowProgress.value = 1;
      return;
    }
    rowProgress.value = withDelay(
      Math.min(index, 7) * 28,
      withTiming(1, { duration: 170, easing: Easing.out(Easing.cubic) }),
    );
  }, [index, reduceMotion, rowProgress, skipEntranceDelay]);

  const rowStyle = useAnimatedStyle(() => ({
    opacity: rowProgress.value,
    transform: [{ translateY: (1 - rowProgress.value) * 10 }],
  }));

  const handlePress = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    onPick();
  }, [onPick]);

  const trimmedAuthor = typeof author === 'string' ? author.trim() : '';

  return (
    <Animated.View style={rowStyle}>
      {index > 0 ? <Hairline /> : null}
      <Pressable
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={
          trimmedAuthor.length > 0 ? `${title} · ${trimmedAuthor}` : title
        }
        style={({ pressed }) => [
          styles.row,
          selected ? styles.rowSelected : null,
          pressed ? styles.pressed : null,
        ]}
      >
        <View style={styles.rowBody}>
          <SerifText
            variant="name"
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[styles.rowTitle, selected ? styles.rowTitleSelected : null]}
          >
            {title}
          </SerifText>
          {trimmedAuthor.length > 0 ? (
            <SansText
              variant="caption"
              numberOfLines={1}
              ellipsizeMode="tail"
              style={styles.rowAuthor}
            >
              {trimmedAuthor}
            </SansText>
          ) : null}
        </View>
        {selected ? (
          <CheckRing checked accessibilityLabel="已选中" />
        ) : (
          <View style={styles.checkPlaceholder} />
        )}
      </Pressable>
    </Animated.View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  modalRoot: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mask: {
    backgroundColor: colors.scrim,
  },
  drawerCard: {
    width: '84%',
    maxWidth: 340,
    backgroundColor: colors.sheet,
    borderRadius: radii.card,
    borderWidth: 1,
    borderColor: colors.hairline,
    overflow: 'hidden',
  },
  drawerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 18,
    paddingRight: 8,
    columnGap: 12,
    minHeight: 56,
  },
  drawerTitle: {
    flexShrink: 1,
    color: colors.ink,
  },
  headerTrailing: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
  },
  countText: {
    color: colors.ink3,
  },
  closeKey: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  list: {
    flexShrink: 1,
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
    minHeight: 48,
    marginHorizontal: 12,
    marginTop: 10,
    marginBottom: 4,
    paddingLeft: 12,
    borderRadius: radii.full,
    backgroundColor: colors.wash,
  },
  searchInput: {
    flex: 1,
    minHeight: 48,
    paddingVertical: 0,
    fontSize: 14,
    lineHeight: 19,
    color: colors.ink,
  },
  searchClearKey: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchEmpty: {
    paddingHorizontal: 18,
    paddingVertical: 14,
    color: colors.ink3,
  },
  row: {
    minHeight: 52,
    paddingHorizontal: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  rowSelected: {
    backgroundColor: colors.wash,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 6,
  },
  rowTitle: {
    color: colors.ink2,
  },
  rowTitleSelected: {
    color: colors.ink,
  },
  rowAuthor: {
    marginTop: 2,
    color: colors.ink3,
  },
  checkPlaceholder: {
    width: 24,
    height: 24,
  },
  pressed: {
    opacity: 0.85,
  },
});

const themedStylesCache = new WeakMap<ThemeColors, ReturnType<typeof createStyles>>();
function getThemedStyles(colors: ThemeColors): ReturnType<typeof createStyles> {
  const cached = themedStylesCache.get(colors);
  if (cached !== undefined) {
    return cached;
  }
  const created = createStyles(colors);
  themedStylesCache.set(colors, created);
  return created;
}
