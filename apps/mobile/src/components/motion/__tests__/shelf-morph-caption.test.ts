/**
 * T-VAN-387-B2 P1-5：书架详单模式作者拼接（进度在前、作者在后）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('GridToListLayoutMorph 详单作者拼接', () => {
  const source = readSource('../GridToListLayoutMorph.tsx');

  it('ShelfMorphBook 新增可选 author 字段', () => {
    expect(source).toContain('readonly author?: string;');
  });

  it('详单说明把 trim 后非空作者拼在进度之后，空作者保持原文案', () => {
    const captionStart = source.indexOf('function listCaption(');
    expect(captionStart).toBeGreaterThan(-1);
    const captionBlock = source.slice(captionStart, source.indexOf('export function GridToListLayoutMorph'));
    expect(captionBlock).toContain('trimmedAuthor');
    expect(captionBlock).toContain('`${baseCaption} · ${trimmedAuthor}`');
    expect(captionBlock).toContain('trimmedAuthor.length > 0 ?');
  });

  it('海报架模式仍使用 compactCaption 回落原 caption', () => {
    expect(source).toContain('caption={book.compactCaption ?? book.caption}');
  });

  it('ShelfMorphBook 新增可选 categoryLabel 与 intro 字段', () => {
    expect(source).toContain('readonly categoryLabel?: string;');
    expect(source).toContain('readonly intro?: string;');
  });

  it('详单模式渲染静态分类小签（ink2、无边框 wash 底）与最多 2 行精炼简介', () => {
    expect(source).toMatch(
      /<SansText\s+variant="caption"\s+numberOfLines=\{1\}\s+style=\{styles\.listCategoryText\}\s*>/,
    );
    expect(source).toContain('listCategoryText: {\n    color: colors.ink2,\n  },');
    expect(source).toMatch(
      /<SansText\s+variant="meta"\s+numberOfLines=\{2\}\s+style=\{styles\.listIntro\}\s*>/,
    );
    expect(source).toContain('listIntro: {\n    marginTop: 3,\n    color: colors.ink2,\n  },');
    expect(source).toContain('backgroundColor: colors.wash,');
    // 详单分类小签是静态 View，绝不使用可点击 Chip 伪装按钮。
    const listStart = source.indexOf('<View style={styles.listBody}>');
    const listEnd = source.indexOf('</View>', source.indexOf('<ProgressLine', listStart));
    const listBody = source.slice(listStart, listEnd);
    expect(listBody).not.toContain('<Chip');
  });
});

describe('Vinyl3dPerspectiveShelf 0% 未读文案统一', () => {
  const source = readSource('../Vinyl3dPerspectiveShelf.tsx');

  it('未开读显示「尚未开读」、读完显示「已读完」、进行中保留百分比', () => {
    expect(source).toContain(
      "percent <= 0 ? '尚未开读' : percent >= 100 ? '已读完' : `读了 ${percent}%`",
    );
    expect(source).toContain("{`${focusedBook?.author ?? ''} · ${progressLabel}`}");
    expect(source).not.toContain('· 读了 ${percent}%');
  });
});
