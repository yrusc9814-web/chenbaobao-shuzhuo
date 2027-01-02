/**
 * T-VAN-387-B2 P1-5：书房顶部去重 / 全部藏书搜索 / 训练选书抽屉搜索接线回归。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('书房顶部书架去重与全部藏书搜索接线', () => {
  const source = readSource('../../../app/index.tsx');

  it('顶部书架改用 selectRecentShelfBooks，标题、册数与焦点全部跟随选区', () => {
    expect(source).toContain('const recentShelf = useMemo(() => selectRecentShelfBooks(books), [books]);');
    expect(source).toContain('title={recentShelf.title}');
    expect(source).toContain('count={`${recentShelf.books.length} 册`}');
    expect(source).toContain('recentShelf.books.find((b) => b.id === focusedId)');
    expect(source).toContain('recentShelf.books.map(toVinylShelfBook)');
    expect(source).toContain('if (!shelfBooks.some((book) => book.id === focusedId))');
    expect(source).toContain('setFocusedId(shelfBooks[0]?.id ?? \'\')');
  });

  it('全部藏书搜索栏：占位符、48dp 清除键、过滤计数与无匹配空态', () => {
    expect(source).toContain('filterLibraryBooks(books, searchQuery)');
    expect(source).toContain('placeholder="搜索书名或作者"');
    expect(source).toContain('accessibilityLabel="清空搜索"');
    expect(source).toContain('width: 48,');
    expect(source).toContain('height: 48,');
    expect(source).toContain('isFiltering\n                  ? `${filteredBooks.length} / ${books.length} 册`\n                  : `${books.length} 册`');
    expect(source).toContain('没有找到匹配的藏书，换个书名或作者试试');
    expect(source).toContain('label="清空搜索"');
    expect(source).toContain('keyboardShouldPersistTaps="handled"');
  });

  it('全部藏书分类筛选接线：动态分类选项、联合过滤、空态重置筛选', () => {
    expect(source).toContain('const [selectedCategory, setSelectedCategory] = useState<BookCategoryFilterKey>(\'all\');');
    expect(source).toContain('buildAvailableCategoryFilters(books)');
    expect(source).toContain('filterBooksByCategory(searchFilteredBooks, selectedCategory)');
    expect(source).toContain('const isCategoryFiltered = selectedCategory !== \'all\';');
    expect(source).toContain('const isFiltering = isSearching || isCategoryFiltered;');
    expect(source).toContain('setSelectedCategory(\'all\');');
    expect(source).toContain('accessibilityLabel={`筛选分类：${option.label}`}');
    expect(source).toContain('当前分类下没有匹配的藏书');
    expect(source).toContain('label="重置筛选"');
    expect(source).toContain('accessibilityLabel="重置筛选"');
  });

  it('N09：handleOpenBook 开头收起搜索态键盘，防止遮挡单书详情底栏', () => {
    expect(source).toContain('Keyboard,');
    const openBookStart = source.indexOf('const handleOpenBook = useCallback(');
    const openBookEnd = source.indexOf('// 章节点击：接通真实阅读器', openBookStart);
    expect(openBookStart).toBeGreaterThan(-1);
    expect(openBookEnd).toBeGreaterThan(openBookStart);
    const openBookBlock = source.slice(openBookStart, openBookEnd);
    expect(openBookBlock).toContain('Keyboard.dismiss();');
    expect(openBookBlock.indexOf('Keyboard.dismiss();')).toBeLessThan(
      openBookBlock.indexOf('library.books.find('),
    );
  });

  it('N04：书架模式提升到 LibraryTab，投射传给 GridToListLayoutMorph 确保无结果重挂载仍保留详单模式', () => {
    expect(source).toContain("const [shelfMode, setShelfMode] = useState<ShelfMorphMode>('grid');");
    expect(source).toContain('initialMode={shelfMode}');
    expect(source).toContain('onModeChange={setShelfMode}');
    const morphStart = source.indexOf('<GridToListLayoutMorph');
    const morphEnd = source.indexOf('/>', morphStart);
    expect(morphStart).toBeGreaterThan(-1);
    const morphBlock = source.slice(morphStart, morphEnd);
    expect(morphBlock).toContain('initialMode={shelfMode}');
    expect(morphBlock).toContain('onModeChange={setShelfMode}');
  });
});

describe('训练选书抽屉 >= 6 本搜索与键盘避让', () => {
  const source = readSource('../../practice/PracticeBookPickerDrawer.tsx');

  it('6 本及以上展示搜索框，支持书名 / 作者过滤与一键清除，关闭重开清空', () => {
    expect(source).toContain('const showSearch = books.length >= 6;');
    expect(source).toContain('placeholder="搜索书名或作者"');
    expect(source).toContain('accessibilityLabel="清空搜索"');
    expect(source).toContain('book.author');
    expect(source).toContain('setQuery(\'\');');
    expect(source).toContain('}, [visible]);');
  });

  it('过滤进行中跳过阶梯延迟，无匹配给出温和空态', () => {
    expect(source).toContain('skipEntranceDelay');
    expect(source).toContain('skipEntranceDelay={isFiltering}');
    expect(source).toContain('没有找到匹配的藏书，换个书名或作者试试');
  });

  it('ScrollView 保留点按响应，仅在 Modal 可见期监听 Keyboard 并补剩余遮挡，基础安全区不变', () => {
    expect(source).toContain('keyboardShouldPersistTaps="handled"');
    expect(source).toContain('Keyboard.addListener(\'keyboardDidShow\'');
    expect(source).toContain('marginBottom: remainingKeyboardInset');
    expect(source).toContain('resolveRemainingKeyboardInset({');
    expect(source).toContain('if (!modalVisible) {');
    expect(source).toContain('onLayout={(event) => {');
    expect(source).toContain('paddingTop: insets.top + 16,');
    expect(source).toContain('paddingBottom: insets.bottom + 16,');
    expect(source).toContain('paddingHorizontal: 16,');
  });
});
