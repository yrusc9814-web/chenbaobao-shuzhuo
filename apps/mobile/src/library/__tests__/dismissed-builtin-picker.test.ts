/**
 * T-VAN-387-B2 P1-6：已收起内置书按本勾选找回（源码接线 + 真实 SQLite 行为）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('DismissedBuiltinBooksCard 按本勾选', () => {
  const cardSource = readSource('../../components/DismissedBuiltinBooksCard.tsx');
  const rowsSource = readSource('../../components/primitives/Rows.tsx');

  it('2 本及以上支持展开勾选、与最新 items 求交集并保留 1 本单键直达', () => {
    expect(cardSource).toContain('readonly items?: readonly DismissedBuiltinBookItem[];');
    expect(cardSource).toContain('readonly onExpandChange?: (expanded: boolean) => void;');
    expect(cardSource).toContain('const canPickByBook = safeItems.length >= 2;');
    expect(cardSource).toContain('availableIds.has(packId)');
    expect(cardSource).toContain('handleToggleItem(item.packId)');
    // QA-FIX：书单行改用整行可点的 CheckSelectRow（内部 CheckRing 纯展示，无嵌套 Pressable）。
    expect(cardSource).toContain('<CheckSelectRow');
    expect(cardSource).not.toContain('<CheckRing');
    expect(rowsSource).toContain('<CheckRing');
    expect(cardSource).toContain('找回所选（${selectedForRestore.length}）');
    expect(cardSource).toContain("'全部找回'");
    expect(cardSource).toContain("'一键找回'");
    expect(cardSource).toContain('onExpandChange?.(next)');
    expect(cardSource).toContain('minHeight: 48,');
    expect(cardSource.match(/<Pressable/g)).toBeNull();
  });

  it('N07：单本收起时在说明文案与一键找回之间展示书名与作者，且不引入 fontWeight', () => {
    expect(cardSource).toContain(
      'const singleItem = !canPickByBook && safeItems.length === 1 ? safeItems[0] : undefined;',
    );
    const singleBranchStart = cardSource.indexOf('{!canPickByBook ? (');
    const singleButtonStart = cardSource.indexOf('<QuietCapsule', singleBranchStart);
    expect(singleBranchStart).toBeGreaterThan(-1);
    expect(singleButtonStart).toBeGreaterThan(singleBranchStart);
    expect(singleBranchStart).toBeGreaterThan(
      cardSource.indexOf('本可离线找回，不消耗流量'),
    );
    const singleMetaBlock = cardSource.slice(singleBranchStart, singleButtonStart);
    expect(singleMetaBlock).toContain('singleItem !== undefined');
    expect(singleMetaBlock).toContain(
      '<SerifText variant="name" numberOfLines={1} style={styles.itemTitle}>',
    );
    expect(singleMetaBlock).toContain('{singleItem.title}');
    expect(singleMetaBlock).toContain(
      '<SansText variant="caption" numberOfLines={1} style={styles.itemAuthor}>',
    );
    expect(singleMetaBlock).toContain('{singleItemAuthor}');
    expect(cardSource).not.toMatch(/fontWeight/);
  });
});

describe('MultiDetentSpringSheet 透传与抬升', () => {
  const sheetSource = readSource('../../components/motion/MultiDetentSpringSheet.tsx');

  it('透传 dismissedBuiltinPacks 与 packIds，展开时抬升到全幅档', () => {
    expect(sheetSource).toContain(
      'readonly dismissedBuiltinPacks?: readonly DismissedBuiltinBookItem[];',
    );
    expect(sheetSource).toContain('onRestoreDismissedBuiltinPacks(packIds);');
    expect(sheetSource).toContain('items={dismissedBuiltinPacks}');
    expect(sheetSource).toContain('sheetRef.current?.snapToIndex(DETENT_INDEX_FULL);');
  });
});

describe('useLibrary / bootstrap 找回护栏', () => {
  const hookSource = readSource('../use-library.ts');
  const bootstrapSource = readSource('../../db/bootstrap.ts');

  it('useLibrary 暴露 dismissedBuiltinPacks 并处理空数组 / 显式无变化 packIds', () => {
    expect(hookSource).toContain(
      'readonly dismissedBuiltinPacks: readonly DismissedBuiltinDemoPack[];',
    );
    expect(hookSource).toContain('setDismissedBuiltinPacks(list);');
    expect(hookSource).toContain('if (packIds !== undefined && packIds.length === 0) {');
    expect(hookSource).toContain('所选内置书暂无可找回的内容');
  });

  it('bootstrap 从静态目录补齐 title / author', () => {
    expect(bootstrapSource).toContain('title: catalogEntry.title,');
    expect(bootstrapSource).toContain('author: catalogEntry.author,');
  });
});
