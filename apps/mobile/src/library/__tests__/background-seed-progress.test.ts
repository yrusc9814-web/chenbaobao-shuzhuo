/**
 * T-VAN-387-B2 P1-8：后台补种进度状态、useLibrary 合并订阅与书房轻提示条。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('后台分批补种进度', () => {
  const initSource = readSource('../../db/init.ts');
  const hookSource = readSource('../use-library.ts');
  const appSource = readSource('../../../app/index.tsx');

  it('init 暴露独立状态与订阅，且状态通知不复用目录变更订阅', () => {
    expect(initSource).toContain('export interface BackgroundDemoSeedState');
    expect(initSource).toContain('readonly active: boolean;');
    expect(initSource).toContain('readonly totalCount: number;');
    expect(initSource).toContain('export function getBackgroundDemoSeedState()');
    expect(initSource).toContain('export function subscribeBackgroundDemoSeedState(');
    const setStateBlock = initSource.slice(
      initSource.indexOf('function setBackgroundDemoSeedActive('),
      initSource.indexOf('/** 读取后台分批补种状态'),
    );
    expect(setStateBlock).not.toContain('notifyDemoCatalogSeedChanged');
  });

  it('useLibrary 状态与总数常量透出，订阅合并进既有首屏订阅 effect（不新增 effect）', () => {
    expect(hookSource).toContain(
      'readonly backgroundSeedActive: boolean;',
    );
    expect(hookSource).toContain('readonly builtinCatalogTotalCount: number;');
    expect(hookSource).toContain('const builtinCatalogTotalCount = DEMO_BOOK_CATALOG.length;');
    expect(hookSource).toContain('getBackgroundDemoSeedState');
    expect(hookSource).toContain('subscribeBackgroundDemoSeedState');
    expect(hookSource.match(/useEffect\(/g) ?? []).toHaveLength(5);
  });

  it('书房仅在就绪、补种活跃且真实 demo_pack 书目未满时显示单行轻提示', () => {
    expect(appSource).toContain("books.filter((book) => book.sourceType === 'demo_pack').length");
    expect(appSource).toContain("status === 'ready' &&");
    expect(appSource).toContain(
      'backgroundSeedActive &&\n    activeBuiltinBookCount < builtinCatalogTotalCount',
    );
    expect(appSource).toContain(
      '正在准备内置书（${activeBuiltinBookCount} / ${builtinCatalogTotalCount}）',
    );
    expect(appSource).toContain('backgroundSeedActive={library.backgroundSeedActive}');
    expect(appSource).toContain(
      'builtinCatalogTotalCount={library.builtinCatalogTotalCount}',
    );
  });

  it('N03 补种启动经 onStarted 确认，批次通知带控制器身份守卫', () => {
    const bootstrapSource = readSource('../../db/bootstrap.ts');
    expect(bootstrapSource).toContain('readonly onStarted?: () => void;');
    expect(initSource).toContain('onStarted: () => {');
    expect(initSource).toContain(
      'if (backgroundSeedAbortController === controller && !controller.signal.aborted) {',
    );
    expect(initSource).toContain(
      'if (controller.signal.aborted || backgroundSeedAbortController !== controller) {',
    );
  });
});

describe('今日金句按日固定接线', () => {
  const useTodaySource = readSource('../../today/use-today.ts');
  const todayStoreSource = readSource('../../db/today-store.ts');

  it('use-today 在挂载 / token 守卫后幂等异步写入，仅变化时落库且失败静默', () => {
    expect(useTodaySource).toContain('syncTodayInspirationPin');
    expect(useTodaySource).toContain('readTodayInspirationPin(driver)');
    expect(useTodaySource).toContain('current.localDate === pin.localDate');
    expect(useTodaySource).toContain('current.rotationIndex === pin.rotationIndex');
    expect(useTodaySource).toContain('current.bookId === pin.bookId');
    expect(useTodaySource).toContain('current.inspirationId === pin.inspirationId');
    expect(useTodaySource).toContain('writeTodayInspirationPin(driver, pin, Date.now())');
    expect(useTodaySource).toContain('bookId: inspiration.bookId,');
    expect(useTodaySource).toContain('next.inspiration !== null');
    const loadPinIdx = useTodaySource.indexOf('syncTodayInspirationPin(driver, {');
    const guardIdx = useTodaySource.indexOf(
      'if (!mountedRef.current || token !== tokenRef.current)',
    );
    expect(loadPinIdx).toBeGreaterThan(guardIdx);
    expect(useTodaySource).toContain('// 固定记录写入失败不打断今日页展示。');
  });

  it('today-store 先读固定记录，命中条件为同日 + bookId/inspirationId 双键且池中仍存在；推荐复用已有 books', () => {
    expect(todayStoreSource).toContain('const pin = await readTodayInspirationPin(driver);');
    expect(todayStoreSource).toContain('pin.localDate === asOfLocalDate');
    expect(todayStoreSource).toContain('pin.rotationIndex === rotationIndex');
    expect(todayStoreSource).toContain(
      'pool.find((row) => row.book_id === pin.bookId && row.id === pin.inspirationId)',
    );
    expect(todayStoreSource).toContain('pool[(index + 1) % pool.length]');
    expect(todayStoreSource).toContain('buildRecommendation(driver, books)');
  });
});
