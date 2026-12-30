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
});
