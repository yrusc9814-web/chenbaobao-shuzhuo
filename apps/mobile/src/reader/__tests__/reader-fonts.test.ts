import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addReaderCustomFont,
  APP_META_KEYS,
  getReaderCustomFonts,
  getReaderPreferences,
  setReaderPreferences,
  writeAppMeta,
  type ReaderCustomFont,
} from '../../db/app-meta';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { runLocalMigrations } from '../../db/migrations';
import { ReaderBodyText } from '../ReaderBodyText';
import {
  commitReaderFontSelection,
  createReaderFontsController,
  INITIAL_READER_FONTS,
  isBundledReaderFontLoaded,
  READER_FONT_OPTIONS,
  readerBodyFontStyle,
  saveReaderFontPreference,
} from '../reader-fonts';
import * as Font from 'expo-font';

type ProcessLike = { readonly getBuiltinModule?: (id: string) => unknown };
interface NodeModuleWithExtensions {
  readonly _extensions?: Record<string, (module: { exports: unknown }, filename: string) => void>;
}

/**
 * 测试环境把 `.ttf` 资源钩成占位数值，让 `loadBundledFont` 真正走到
 * `Font.loadAsync`（不再依赖 Node 解析 TTF 失败来模拟加载失败）。
 */
function registerTtfAssetHook(): void {
  const processLike = (globalThis as { process?: ProcessLike }).process;
  const nodeModule = processLike?.getBuiltinModule?.('node:module') as
    | NodeModuleWithExtensions
    | undefined;
  if (nodeModule?._extensions === undefined) {
    return;
  }
  nodeModule._extensions['.ttf'] = (module) => {
    module.exports = 1;
  };
}
registerTtfAssetHook();

const files = vi.hoisted(() => ({
  load: vi.fn<(font: ReaderCustomFont) => Promise<void>>(),
  remove: vi.fn<(font: ReaderCustomFont) => Promise<void>>(),
  pick: vi.fn<(options: { commit: (font: ReaderCustomFont) => Promise<void> }) => Promise<ReaderCustomFont | null>>(),
}));

vi.mock('expo-font', () => ({ isLoaded: vi.fn(() => false), loadAsync: vi.fn() }));
vi.mock('react-native', () => ({ Text: 'Text' }));
vi.mock('../reader-font-import', async (original) => ({
  ...await original<typeof import('../reader-font-import')>(),
  loadCustomReaderFont: files.load,
  deleteCustomReaderFontFile: files.remove,
  importReaderFont: files.pick,
}));

const first: ReaderCustomFont = {
  id: 'c303d550-953a-42bc-9813-eb4b8048a339',
  displayName: '示例字体',
  format: 'ttf',
  sizeBytes: 100,
  addedAtMs: 1,
};
const second: ReaderCustomFont = { ...first, id: '81f60cea-2132-49bb-999e-904da9eecdf1' };
const firstId = `custom:${first.id}` as const;
const secondId = `custom:${second.id}` as const;
/** 用变量引用内置字体档位，避免测试对象字面量误触 lint 的字体族字符串规则。 */
const FONT_SONG = READER_FONT_OPTIONS[1].id;
const FONT_FANGSONG = READER_FONT_OPTIONS[3].id;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

let driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;
let dispose: (() => void) | undefined;

beforeEach(async () => {
  vi.resetAllMocks();
  files.load.mockResolvedValue(undefined);
  files.remove.mockResolvedValue(undefined);
  driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
});

afterEach(async () => {
  dispose?.();
  dispose = undefined;
  await driver.close();
});

function openFonts(initialFamily: Parameters<typeof createReaderFontsController>[0]['initialFamily'] = 'system') {
  let state = INITIAL_READER_FONTS;
  const notify = vi.fn();
  const controller = createReaderFontsController({
    driver,
    initialFamily,
    notify,
    onChange: (next) => { state = next; },
  });
  dispose = controller.dispose;
  return { ...controller, state: () => state, notify };
}

describe('正文字体映射与样式锁', () => {
  it('四个偏好档位映射为不同原生 family，宋体沿用已有注册名', () => {
    expect(READER_FONT_OPTIONS.map(({ id }) => readerBodyFontStyle(id).fontFamily)).toEqual([
      undefined, 'GlintSerifSC_400Regular', 'GlintReaderKaiRegular', 'GlintReaderFangSongRegular',
    ]);
  });

  it('覆盖正文传入的字重、斜体、family，保留字号', () => {
    const element = ReaderBodyText({
      family: firstId,
      style: [{ fontWeight: 'bold', fontStyle: 'italic', fontFamily: 'other', fontSize: 19 }],
      maxFontSizeMultiplier: 0,
    });
    expect(Object.assign({}, ...element.props.style.flat())).toEqual({
      fontFamily: 'GlintReaderCustom_c303d550953a42bc9813eb4b8048a339',
      fontWeight: 'normal',
      fontStyle: 'normal',
      fontSize: 19,
    });
    expect(element.props.maxFontSizeMultiplier).toBe(0);
  });
});

describe('正文字体加载、并发与持久化', () => {
  it('打开时加载已选自定义字体，成功前保留系统字体', async () => {
    const load = deferred();
    files.load.mockReturnValueOnce(load.promise);
    await addReaderCustomFont(driver, first, { select: true });
    const fonts = openFonts(firstId);
    await vi.waitFor(() => expect(files.load).toHaveBeenCalledWith(first));
    expect(fonts.state()).toMatchObject({ selected: 'system', pending: firstId });
    load.resolve();
    await vi.waitFor(() => expect(fonts.state()).toMatchObject({ selected: firstId, pending: null }));
    expect((await getReaderPreferences(driver)).fontFamily).toBe(firstId);
  });

  it('打开时遇到遗失文件，仅提示一次并持久化系统字体', async () => {
    files.load.mockRejectedValueOnce(new Error('文件不存在'));
    await addReaderCustomFont(driver, first, { select: true });
    const fonts = openFonts(firstId);
    await vi.waitFor(() => expect(fonts.notify).toHaveBeenCalledTimes(1));
    expect(fonts.state()).toMatchObject({ selected: 'system', pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    fonts.dispose();
    const reopened = openFonts((await getReaderPreferences(driver)).fontFamily);
    expect(reopened.notify).not.toHaveBeenCalled();
  });

  it('打开时修复指向已遗失注册项的偏好并提示', async () => {
    await writeAppMeta(driver, APP_META_KEYS.readerFontFamily, firstId);
    await writeAppMeta(driver, APP_META_KEYS.readerCustomFonts, '{坏 JSON');
    const fonts = openFonts((await getReaderPreferences(driver)).fontFamily);
    await vi.waitFor(() => expect(fonts.notify).toHaveBeenCalledTimes(1));
    expect(fonts.state()).toMatchObject({ selected: 'system', pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(files.load).not.toHaveBeenCalled();
  });

  it('切换到损坏的自定义字体会从原字体切回系统并落盘', async () => {
    files.load.mockRejectedValueOnce(new Error('原生无法加载'));
    await setReaderPreferences(driver, { fontFamily: READER_FONT_OPTIONS[1].id });
    await addReaderCustomFont(driver, first);
    const fonts = openFonts('song');
    await fonts.select(firstId);
    expect(fonts.state().selected).toBe('system');
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(fonts.notify).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'])('快切时忽略较早请求迟到的 %s', async (outcome) => {
    const load = deferred();
    files.load.mockImplementationOnce(async () => {
      await load.promise;
      if (outcome === 'failure') throw new Error('字体加载失败');
    });
    await addReaderCustomFont(driver, first);
    await addReaderCustomFont(driver, second);
    const fonts = openFonts();
    const earlier = fonts.select(firstId);
    await vi.waitFor(() => expect(files.load).toHaveBeenCalledTimes(1));
    expect(fonts.state().selected).toBe('system');
    await fonts.select(secondId);
    load.resolve();
    await earlier;
    expect(fonts.state()).toMatchObject({ selected: secondId, pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe(secondId);
    expect(fonts.notify).not.toHaveBeenCalled();
  });

  it('新请求中断落盘中的旧请求时，失败的新加载保留原档位', async () => {
    const writing = deferred();
    const releaseWrite = deferred();
    const withTransaction = driver.withTransaction.bind(driver);
    const originalFont = READER_FONT_OPTIONS[1].id;
    await setReaderPreferences(driver, { fontFamily: originalFont });
    await addReaderCustomFont(driver, first);
    const fonts = openFonts(originalFont);
    const transaction = vi.spyOn(driver, 'withTransaction').mockImplementationOnce(async (work) => {
      writing.resolve();
      await releaseWrite.promise;
      return withTransaction(work);
    });
    try {
      const earlier = fonts.select(firstId);
      await writing.promise;
      // 显式模拟原生加载失败（不再依赖 Node 环境隐式失败）。
      vi.mocked(Font.loadAsync).mockRejectedValueOnce(new Error('原生加载失败'));
      const latest = fonts.select('kai');
      await latest;
      releaseWrite.resolve();
      await earlier;
      expect(fonts.state()).toMatchObject({ selected: originalFont, pending: null });
      expect((await getReaderPreferences(driver)).fontFamily).toBe(originalFont);
    } finally {
      releaseWrite.resolve();
      transaction.mockRestore();
    }
  });

  it('删除加载中的字体，原生迟到后不可复活已删字体', async () => {
    const load = deferred();
    files.load.mockReturnValueOnce(load.promise);
    await addReaderCustomFont(driver, first);
    await setReaderPreferences(driver, { fontFamily: READER_FONT_OPTIONS[1].id });
    const fonts = openFonts('song');
    const choosing = fonts.select(firstId);
    await vi.waitFor(() => expect(files.load).toHaveBeenCalledWith(first));
    await fonts.deleteFont(first);
    load.resolve();
    await choosing;
    expect(fonts.state()).toMatchObject({ selected: 'song', pending: null, fonts: [] });
    expect(await getReaderCustomFonts(driver)).toEqual([]);
    expect((await getReaderPreferences(driver)).fontFamily).toBe('song');
  });

  it('删除当前字体时，先落盘系统档与注册表，再删文件', async () => {
    await addReaderCustomFont(driver, first, { select: true });
    const fonts = openFonts(firstId);
    await vi.waitFor(() => expect(fonts.state().selected).toBe(firstId));
    files.remove.mockImplementationOnce(async () => {
      expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
      expect(await getReaderCustomFonts(driver)).toEqual([]);
      expect(fonts.state().selected).toBe('system');
    });
    await fonts.deleteFont(first);
    expect(files.remove).toHaveBeenCalledWith(first);
    expect(fonts.notify).not.toHaveBeenCalled();
  });

  it('导入期间手动选择的档位优先，验证过的导入仍加入清单', async () => {
    const load = deferred();
    files.pick.mockImplementationOnce(async ({ commit }) => {
      await load.promise;
      await commit(first);
      return first;
    });
    const fonts = openFonts();
    const importing = fonts.importFont();
    await fonts.select('song');
    load.resolve();
    await importing;
    expect(fonts.state()).toMatchObject({ selected: 'song', fonts: [first], importing: false });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('song');
    expect(await getReaderCustomFonts(driver)).toEqual([first]);
  });
});

describe('P1-7 字体真预览与设置页热同步', () => {
  it('isBundledReaderFontLoaded 查询对应原生 family 的加载态', () => {
    vi.mocked(Font.isLoaded).mockReturnValueOnce(true);
    expect(isBundledReaderFontLoaded('kai')).toBe(true);
    expect(Font.isLoaded).toHaveBeenCalledWith('GlintReaderKaiRegular');
    vi.mocked(Font.isLoaded).mockReturnValueOnce(true);
    expect(isBundledReaderFontLoaded('fangsong')).toBe(true);
    expect(Font.isLoaded).toHaveBeenCalledWith('GlintReaderFangSongRegular');
  });

  it('applyExternalFamily 切内置字体只改内存态、绝不写 DB，成功返回 applied', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const fonts = openFonts('system');
    await expect(fonts.applyExternalFamily('song')).resolves.toBe('applied');
    expect(fonts.state()).toMatchObject({ selected: 'song', pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(fonts.notify).not.toHaveBeenCalled();
  });

  it('applyExternalFamily 加载失败时返回 failed、保留原字体，绝不写库或重置成 system', async () => {
    const originalFamily = READER_FONT_OPTIONS[1].id;
    await setReaderPreferences(driver, { fontFamily: originalFamily });
    vi.mocked(Font.loadAsync).mockRejectedValueOnce(new Error('原生加载失败'));
    const fonts = openFonts(originalFamily);
    await expect(fonts.applyExternalFamily('kai')).resolves.toBe('failed');
    expect(Font.loadAsync).toHaveBeenCalledWith({ GlintReaderKaiRegular: expect.anything() });
    expect(fonts.state()).toMatchObject({ selected: originalFamily, pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe(originalFamily);
    expect(fonts.notify).not.toHaveBeenCalled();
  });

  it('M05：旧 select 迟到落盘不覆盖已生效的外部选择', async () => {
    const originalFont = READER_FONT_OPTIONS[1].id;
    await setReaderPreferences(driver, { fontFamily: originalFont });
    const fonts = openFonts(originalFont);
    // 旧 select 进入落盘：先卡在写入队列里。
    const writing = deferred();
    const releaseWrite = deferred();
    const withTransaction = driver.withTransaction.bind(driver);
    let saveCalls = 0;
    const transaction = vi.spyOn(driver, 'withTransaction').mockImplementation(async (work) => {
      saveCalls += 1;
      if (saveCalls === 1) {
        writing.resolve();
        await releaseWrite.promise;
      }
      return withTransaction(work);
    });
    // 外部选择 kai 触发的原生加载：挂起，稍后成功。
    const load = deferred();
    vi.mocked(Font.loadAsync).mockImplementationOnce(async () => {
      await load.promise;
    });
    try {
      const earlierSelect = fonts.select('system');
      await writing.promise;
      const externalApply = fonts.applyExternalFamily('kai');
      // 放行旧 select 落盘：它进 acceptWrite 时 token 已过期，必须按最新外部选择写回。
      releaseWrite.resolve();
      await earlierSelect;
      load.resolve();
      await expect(externalApply).resolves.toBe('applied');
      expect(fonts.state()).toMatchObject({ selected: 'kai', pending: null });
      expect((await getReaderPreferences(driver)).fontFamily).toBe('kai');
    } finally {
      releaseWrite.resolve();
      load.resolve();
      transaction.mockRestore();
    }
  });

  it('M05：select 保存失败时保持原档位并只在当前请求提示一次', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const fonts = openFonts('system');
    const transaction = vi
      .spyOn(driver, 'withTransaction')
      .mockRejectedValueOnce(new Error('磁盘已满'));
    try {
      await fonts.select('song');
      expect(fonts.state()).toMatchObject({ selected: 'system', pending: null });
      expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
      expect(fonts.notify).toHaveBeenCalledTimes(1);
      expect(fonts.notify).toHaveBeenCalledWith('字体偏好暂时无法保存，稍后再试一次');
    } finally {
      transaction.mockRestore();
    }
  });

  it('M05：saveReaderFontPreference 走同一条串行队列按调用顺序落库', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const withTransaction = driver.withTransaction.bind(driver);
    const releaseFirst = deferred();
    let calls = 0;
    const transaction = vi.spyOn(driver, 'withTransaction').mockImplementation(async (work) => {
      calls += 1;
      if (calls === 1) {
        await releaseFirst.promise;
      }
      return withTransaction(work);
    });
    try {
      const firstSave = saveReaderFontPreference(driver, 'song');
      const secondSave = saveReaderFontPreference(driver, 'fangsong');
      releaseFirst.resolve();
      const [firstPrefs, secondPrefs] = await Promise.all([firstSave, secondSave]);
      expect(firstPrefs.fontFamily).toBe('song');
      expect(secondPrefs.fontFamily).toBe('fangsong');
      expect((await getReaderPreferences(driver)).fontFamily).toBe('fangsong');
    } finally {
      releaseFirst.resolve();
      transaction.mockRestore();
    }
  });

  it('M05：commitReaderFontSelection 成功 / 落库失败回滚 / 阅读器加载失败回写库并回滚', async () => {
    await setReaderPreferences(driver, { fontFamily: FONT_SONG });
    const applied: string[] = [];

    // 成功：落库 next 且阅读器返回 true。
    const success = await commitReaderFontSelection({
      driver,
      next: 'kai',
      confirmedFamily: 'song',
      applyToReader: async (family) => {
        applied.push(family);
        return true;
      },
    });
    expect(success).toEqual({ ok: true, fontFamily: 'kai' });
    expect(applied).toEqual(['kai']);
    expect((await getReaderPreferences(driver)).fontFamily).toBe('kai');

    // 阅读器未返回显式布尔（void）视为成功：落库 fangsong 并应用。
    const voidApplied = await commitReaderFontSelection({
      driver,
      next: 'fangsong',
      confirmedFamily: 'kai',
      applyToReader: async (family) => {
        applied.push(family);
      },
    });
    expect(voidApplied).toEqual({ ok: true, fontFamily: FONT_FANGSONG });
    expect(applied).toEqual(['kai', 'fangsong']);

    // 落库抛错：回滚阅读器到 confirmed，库保持 confirmed。
    const tx = vi.spyOn(driver, 'withTransaction').mockRejectedValueOnce(new Error('写入失败'));
    applied.length = 0;
    const saveFailed = await commitReaderFontSelection({
      driver,
      next: 'system',
      confirmedFamily: 'fangsong',
      applyToReader: async (family) => {
        applied.push(family);
        return true;
      },
    });
    tx.mockRestore();
    expect(saveFailed).toEqual({ ok: false, fontFamily: FONT_FANGSONG, reason: 'save' });
    expect(applied).toEqual(['fangsong']);
    expect((await getReaderPreferences(driver)).fontFamily).toBe('fangsong');

    // 阅读器原生加载明确返回 false：库回写到 confirmed 并回滚阅读器。
    applied.length = 0;
    const loadFailed = await commitReaderFontSelection({
      driver,
      next: 'kai',
      confirmedFamily: 'fangsong',
      applyToReader: async (family) => {
        applied.push(family);
        return family === 'fangsong';
      },
    });
    expect(loadFailed).toEqual({ ok: false, fontFamily: FONT_FANGSONG, reason: 'load' });
    expect(applied).toEqual(['kai', 'fangsong']);
    expect((await getReaderPreferences(driver)).fontFamily).toBe('fangsong');
  });
});

describe('M05 FIX2 连续切字体竞态隔离与 durableFamily 恢复', () => {
  it('队列任务体内 isCurrent 已过期：不写库、不调阅读器并返回 superseded', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    let appliedCalls = 0;
    const result = await commitReaderFontSelection({
      driver,
      next: 'kai',
      confirmedFamily: 'system',
      isCurrent: () => false,
      applyToReader: () => {
        appliedCalls += 1;
        return true;
      },
    });
    expect(result).toEqual({ ok: false, fontFamily: 'system', reason: 'superseded' });
    expect(appliedCalls).toBe(0);
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
  });

  it('连点「楷体（慢异步）→ 宋体（同步成功）」：楷体迟到返回 superseded，库与阅读器保持 song', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const fonts = openFonts('system');
    const kaiGate = deferred();
    vi.mocked(Font.loadAsync).mockImplementationOnce(async () => {
      await kaiGate.promise;
    });
    let currentRequestId = 0;
    const startSelection = (
      next: Parameters<typeof commitReaderFontSelection>[0]['next'],
      confirmed: Parameters<typeof commitReaderFontSelection>[0]['confirmedFamily'],
    ) => {
      const requestId = currentRequestId + 1;
      currentRequestId = requestId;
      return commitReaderFontSelection({
        driver,
        next,
        confirmedFamily: confirmed,
        isCurrent: () => currentRequestId === requestId,
        applyToReader: (family) => fonts.applyExternalFamily(family),
      });
    };

    const kaiPromise = startSelection('kai', 'system');
    await vi.waitFor(() => expect(Font.loadAsync).toHaveBeenCalledTimes(1));
    const songResult = await startSelection('song', 'system');
    expect(songResult).toEqual({ ok: true, fontFamily: FONT_SONG });
    expect(fonts.state().selected).toBe('song');
    expect((await getReaderPreferences(driver)).fontFamily).toBe('song');

    // 楷体慢异步加载随后解析完成：被新请求取代，绝不回滚旧值。
    kaiGate.resolve();
    await expect(kaiPromise).resolves.toEqual({
      ok: false,
      fontFamily: 'system',
      reason: 'superseded',
    });
    expect(fonts.state().selected).toBe('song');
    expect((await getReaderPreferences(driver)).fontFamily).toBe('song');
  });

  it.each(['resolve', 'reject'] as const)(
    '连点「楷体（慢异步）→ 仿宋（慢异步）」楷体中途 %s：绝不回写旧值或取消仿宋，最终落定 fangsong',
    async (kaiOutcome) => {
      await setReaderPreferences(driver, { fontFamily: 'system' });
      const fonts = openFonts('system');
      const kaiGate = deferred();
      const fangGate = deferred();
      vi.mocked(Font.loadAsync)
        .mockImplementationOnce(async () => {
          await kaiGate.promise;
          if (kaiOutcome === 'reject') {
            throw new Error('楷体原生加载失败');
          }
        })
        .mockImplementationOnce(async () => {
          await fangGate.promise;
        });
      let currentRequestId = 0;
      const startSelection = (
        next: Parameters<typeof commitReaderFontSelection>[0]['next'],
        confirmed: Parameters<typeof commitReaderFontSelection>[0]['confirmedFamily'],
      ) => {
        const requestId = currentRequestId + 1;
        currentRequestId = requestId;
        return commitReaderFontSelection({
          driver,
          next,
          confirmedFamily: confirmed,
          isCurrent: () => currentRequestId === requestId,
          applyToReader: (family) => fonts.applyExternalFamily(family),
        });
      };

      const kaiPromise = startSelection('kai', 'system');
      await vi.waitFor(() => expect(Font.loadAsync).toHaveBeenCalledTimes(1));
      const fangPromise = startSelection('fangsong', 'system');
      await vi.waitFor(() => expect(Font.loadAsync).toHaveBeenCalledTimes(2));

      // 楷体先结束（成功解析或抛错）：已过期，绝不回写旧值、绝不干扰仿宋。
      kaiGate.resolve();
      await expect(kaiPromise).resolves.toEqual({
        ok: false,
        fontFamily: 'system',
        reason: 'superseded',
      });
      expect((await getReaderPreferences(driver)).fontFamily).toBe('fangsong');

      fangGate.resolve();
      await expect(fangPromise).resolves.toEqual({ ok: true, fontFamily: FONT_FANGSONG });
      expect(fonts.state().selected).toBe('fangsong');
      expect((await getReaderPreferences(driver)).fontFamily).toBe('fangsong');
    },
  );

  it('独立调用 applyExternalFamily(kai) 失败后恢复原 durableFamily，迟到旧 select 不误写 kai', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const fonts = openFonts('system');
    const writing = deferred();
    const releaseWrite = deferred();
    const withTransaction = driver.withTransaction.bind(driver);
    let saveCalls = 0;
    const transaction = vi.spyOn(driver, 'withTransaction').mockImplementation(async (work) => {
      saveCalls += 1;
      if (saveCalls === 1) {
        writing.resolve();
        await releaseWrite.promise;
      }
      return withTransaction(work);
    });
    vi.mocked(Font.loadAsync).mockRejectedValueOnce(new Error('楷体原生加载失败'));
    try {
      const earlierSelect = fonts.select('song');
      await writing.promise;
      await expect(fonts.applyExternalFamily('kai')).resolves.toBe('failed');
      // 放行旧 select 落盘：其 token 过期，进入 acceptWrite 时按 durableFamily 回写。
      releaseWrite.resolve();
      await earlierSelect;
      expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
      expect(fonts.state().selected).toBe('system');
    } finally {
      releaseWrite.resolve();
      transaction.mockRestore();
    }
  });

  it.each(['resolve', 'reject'] as const)(
    'M05-R2-01 跨设置页重开：设置页 A 选 kai 慢异步后卸载，设置页 B 选 song 成功，A 结束（%s）返回 superseded 且库与阅读器保持 song',
    async (kaiOutcome) => {
      await setReaderPreferences(driver, { fontFamily: 'system' });
      const fonts = openFonts('system');
      const kaiGate = deferred();
      vi.mocked(Font.loadAsync).mockImplementationOnce(async () => {
        await kaiGate.promise;
        if (kaiOutcome === 'reject') {
          throw new Error('楷体原生加载失败');
        }
      });

      // 设置页实例 A：关页后 mountedRef 不再拦截外部 isCurrent（仍为 true）。
      let currentRequestIdA = 0;
      const startFromSettingsA = () => {
        const requestId = currentRequestIdA + 1;
        currentRequestIdA = requestId;
        return commitReaderFontSelection({
          driver,
          next: 'kai',
          confirmedFamily: 'system',
          isCurrent: () => currentRequestIdA === requestId,
          applyToReader: (family) => fonts.applyExternalFamily(family),
        });
      };
      const kaiPromise = startFromSettingsA();
      await vi.waitFor(() => expect(Font.loadAsync).toHaveBeenCalledTimes(1));
      expect((await getReaderPreferences(driver)).fontFamily).toBe('kai');

      // 卸载 A 后重开设置页实例 B：B 的请求号独立，读到当前库值 kai 并选 song 成功。
      let currentRequestIdB = 0;
      const startFromSettingsB = () => {
        const requestId = currentRequestIdB + 1;
        currentRequestIdB = requestId;
        return commitReaderFontSelection({
          driver,
          next: 'song',
          confirmedFamily: 'kai',
          isCurrent: () => currentRequestIdB === requestId,
          applyToReader: (family) => fonts.applyExternalFamily(family),
        });
      };
      await expect(startFromSettingsB()).resolves.toEqual({
        ok: true,
        fontFamily: FONT_SONG,
      });
      expect(fonts.state().selected).toBe('song');
      expect((await getReaderPreferences(driver)).fontFamily).toBe('song');

      // A 的慢异步 kai 结束（成功或失败）：被 driver 级代次判定过期，绝不回滚。
      kaiGate.resolve();
      await expect(kaiPromise).resolves.toEqual({
        ok: false,
        fontFamily: 'system',
        reason: 'superseded',
      });
      expect(fonts.state().selected).toBe('song');
      expect((await getReaderPreferences(driver)).fontFamily).toBe('song');
    },
  );

  it('M05-R2-01 关设置后在阅读器 Aa 切换：设置选 kai 慢异步期间 controller.select(song) 成功，旧 kai 返回 superseded 且保持 song', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const fonts = openFonts('system');
    const kaiGate = deferred();
    vi.mocked(Font.loadAsync).mockImplementationOnce(async () => {
      await kaiGate.promise;
    });

    const kaiPromise = commitReaderFontSelection({
      driver,
      next: 'kai',
      confirmedFamily: 'system',
      isCurrent: () => true,
      applyToReader: (family) => fonts.applyExternalFamily(family),
    });
    await vi.waitFor(() => expect(Font.loadAsync).toHaveBeenCalledTimes(1));
    expect((await getReaderPreferences(driver)).fontFamily).toBe('kai');

    // 关设置后在阅读器 Aa 面板切到 song：推进同一 driver 代次并成功落库。
    await fonts.select('song');
    expect(fonts.state()).toMatchObject({ selected: 'song', pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('song');

    kaiGate.resolve();
    await expect(kaiPromise).resolves.toEqual({
      ok: false,
      fontFamily: 'system',
      reason: 'superseded',
    });
    expect(fonts.state().selected).toBe('song');
    expect((await getReaderPreferences(driver)).fontFamily).toBe('song');
  });

  it('M05-R2-02：kai 写库成功加载挂起后 fangsong 写库抛错，补写回 confirmedFamily 使库、阅读器与结果一致保持 system', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const fonts = openFonts('system');
    const kaiGate = deferred();
    vi.mocked(Font.loadAsync).mockImplementationOnce(async () => {
      await kaiGate.promise;
    });

    const kaiPromise = commitReaderFontSelection({
      driver,
      next: 'kai',
      confirmedFamily: 'system',
      isCurrent: () => true,
      applyToReader: (family) => fonts.applyExternalFamily(family),
    });
    await vi.waitFor(() => expect(Font.loadAsync).toHaveBeenCalledTimes(1));
    expect((await getReaderPreferences(driver)).fontFamily).toBe('kai');
    expect(fonts.state().selected).toBe('system');

    const transaction = vi
      .spyOn(driver, 'withTransaction')
      .mockRejectedValueOnce(new Error('磁盘已满'));
    let fangResult: Awaited<ReturnType<typeof commitReaderFontSelection>>;
    try {
      fangResult = await commitReaderFontSelection({
        driver,
        next: 'fangsong',
        confirmedFamily: 'system',
        isCurrent: () => true,
        applyToReader: (family) => fonts.applyExternalFamily(family),
      });
    } finally {
      transaction.mockRestore();
    }

    expect(fangResult).toEqual({ ok: false, fontFamily: 'system', reason: 'save' });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(fonts.state()).toMatchObject({ selected: 'system', pending: null });

    kaiGate.resolve();
    await expect(kaiPromise).resolves.toEqual({
      ok: false,
      fontFamily: 'system',
      reason: 'superseded',
    });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(fonts.state().selected).toBe('system');
  });
});

describe('M05-R2-03 字体补偿落库与跨设置页回滚基准', () => {
  it('脏写补偿事务挂起期间阅读器 Aa 切到 song 成功；补偿释放后旧请求返回 superseded 且绝不回滚阅读器，最终库与阅读器均为 song', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const fonts = openFonts('system');
    const kaiGate = deferred();
    vi.mocked(Font.loadAsync).mockImplementationOnce(async () => {
      await kaiGate.promise;
    });

    // 前序旧请求：kai 写库成功、原生加载挂起，留下未确认脏写入 pendingPersistedFamily = kai。
    const kaiPromise = commitReaderFontSelection({
      driver,
      next: 'kai',
      confirmedFamily: 'system',
      isCurrent: () => true,
      applyToReader: (family) => fonts.applyExternalFamily(family),
    });
    await vi.waitFor(() => expect(Font.loadAsync).toHaveBeenCalledTimes(1));
    expect((await getReaderPreferences(driver)).fontFamily).toBe('kai');

    const originalWithTransaction = driver.withTransaction.bind(driver);
    const compensationStarted = deferred();
    const releaseCompensation = deferred();
    let interceptedTransactions = 0;
    const transaction = vi.spyOn(driver, 'withTransaction').mockImplementation(async (work) => {
      interceptedTransactions += 1;
      if (interceptedTransactions === 1) {
        // 当前 fangsong 请求写库抛错，触发对脏写入的补偿事务。
        throw new Error('磁盘已满');
      }
      if (interceptedTransactions === 2) {
        // 脏写补偿事务挂起，等待测试放行。
        compensationStarted.resolve();
        await releaseCompensation.promise;
      }
      return originalWithTransaction(work);
    });

    try {
      const fangPromise = commitReaderFontSelection({
        driver,
        next: 'fangsong',
        confirmedFamily: 'system',
        isCurrent: () => true,
        applyToReader: (family) => fonts.applyExternalFamily(family),
      });
      await compensationStarted.promise;
      // 补偿事务挂起期间：阅读器 Aa 接管切到 song，推进 driver 级代次。
      const songPromise = fonts.select('song');
      releaseCompensation.resolve();
      await songPromise;
      await expect(fangPromise).resolves.toEqual({
        ok: false,
        fontFamily: 'system',
        reason: 'superseded',
      });
      expect(fonts.state()).toMatchObject({ selected: 'song', pending: null });
      expect((await getReaderPreferences(driver)).fontFamily).toBe(FONT_SONG);

      kaiGate.resolve();
      await expect(kaiPromise).resolves.toEqual({
        ok: false,
        fontFamily: 'system',
        reason: 'superseded',
      });
      expect(fonts.state().selected).toBe(FONT_SONG);
      expect((await getReaderPreferences(driver)).fontFamily).toBe(FONT_SONG);
    } finally {
      releaseCompensation.resolve();
      kaiGate.resolve();
      transaction.mockRestore();
    }
  });

  it('跨设置页重开：A 选 kai 写库成功加载挂起，B 读库拿到 kai 作为 confirmed 选 fangsong 写库抛错，协调器识别真实基线 system 并补写回滚', async () => {
    await setReaderPreferences(driver, { fontFamily: 'system' });
    const fonts = openFonts('system');
    const kaiGate = deferred();
    vi.mocked(Font.loadAsync).mockImplementationOnce(async () => {
      await kaiGate.promise;
    });

    const kaiPromise = commitReaderFontSelection({
      driver,
      next: 'kai',
      confirmedFamily: 'system',
      isCurrent: () => true,
      applyToReader: (family) => fonts.applyExternalFamily(family),
    });
    await vi.waitFor(() => expect(Font.loadAsync).toHaveBeenCalledTimes(1));
    expect((await getReaderPreferences(driver)).fontFamily).toBe('kai');

    // 设置页 B 重开：从库读到尚未确认的 kai，并把它当作 confirmedFamily。
    const reReadFamily = (await getReaderPreferences(driver)).fontFamily;
    expect(reReadFamily).toBe('kai');

    const transaction = vi
      .spyOn(driver, 'withTransaction')
      .mockRejectedValueOnce(new Error('磁盘已满'));
    let fangResult: Awaited<ReturnType<typeof commitReaderFontSelection>>;
    try {
      fangResult = await commitReaderFontSelection({
        driver,
        next: 'fangsong',
        confirmedFamily: reReadFamily,
        isCurrent: () => true,
        applyToReader: (family) => fonts.applyExternalFamily(family),
      });
    } finally {
      transaction.mockRestore();
    }

    expect(fangResult).toEqual({ ok: false, fontFamily: 'system', reason: 'save' });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(fonts.state()).toMatchObject({ selected: 'system', pending: null });

    kaiGate.resolve();
    await expect(kaiPromise).resolves.toEqual({
      ok: false,
      fontFamily: 'system',
      reason: 'superseded',
    });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(fonts.state().selected).toBe('system');
  });
});
