/**
 * lucide-react-native 按需编译 Babel 插件测试（P2-E）。
 *
 * 验证：
 * 1. 全仓所有业务文件中的 `lucide-react-native` 具名值导入都能无损改写到真实存在的
 *    `lucide-react-native/icons/<slug>` 子路径，且目标 `.mjs` 文件存在 default 导出；
 * 2. 别名（`X as CloseIcon`）、纯类型导入（`import type { LucideIcon }`）、混合导入
 *    （`import { ArrowLeft, type LucideIcon }`）、非图标导出（`createLucideIcon` / `Icon` /
 *    `LucideProvider` / `useLucideContext`）、别名图标（`AlarmCheck`）、后缀变体
 *    （`XIcon` / `LucideX`）、命名空间导入与副作用导入均被安全无损处理；
 * 3. 在完整 `apps/mobile/babel.config.js`（`babel-preset-expo` + `./lucide-babel-plugin`）
 *    下真实 transform 业务组件文件无报错，且产物中零桶导入残留。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const babel = require('@babel/core') as {
  transformSync: (
    code: string,
    options: Record<string, unknown>,
  ) => { code: string | null } | null;
  transformFileSync: (
    filename: string,
    options: Record<string, unknown>,
  ) => { code: string | null } | null;
};

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = path.resolve(TEST_DIR, '../..');
const PLUGIN_PATH = path.join(MOBILE_ROOT, 'lucide-babel-plugin.js');
const BABEL_CONFIG_PATH = path.join(MOBILE_ROOT, 'babel.config.js');
const lucideBabelPlugin = require(PLUGIN_PATH) as {
  buildIconExportMap: (dir?: string | null) => Map<string, string>;
  resolveLucidePackageDir: () => string | null;
};

const EXCLUDED_DIRS = new Set(['node_modules', 'android', 'ios', '.expo', 'dist', '__tests__']);
const SOURCE_EXTS = new Set(['.ts', '.tsx']);

function collectMobileSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      collectMobileSourceFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXTS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

function transformWithPluginOnly(code: string, filename = 'sample.tsx'): string {
  const result = babel.transformSync(code, {
    filename,
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: ['typescript', 'jsx'] },
    plugins: [PLUGIN_PATH],
  });
  return result?.code ?? '';
}

function transformWithMobileConfig(filename: string): string {
  const result = babel.transformFileSync(filename, {
    cwd: MOBILE_ROOT,
    configFile: BABEL_CONFIG_PATH,
    babelrc: false,
  });
  return result?.code ?? '';
}

describe('lucide-react-native Babel 按需编译插件', () => {
  const lucideDir = lucideBabelPlugin.resolveLucidePackageDir();
  const iconMap = lucideBabelPlugin.buildIconExportMap(lucideDir);

  it('能够解析 lucide-react-native 包并建立图标导出映射', () => {
    expect(lucideDir).not.toBeNull();
    expect(iconMap.size).toBeGreaterThan(2000);
    expect(iconMap.get('ArrowLeft')).toBe('lucide-react-native/icons/arrow-left');
    expect(iconMap.get('AlarmCheck')).toBe('lucide-react-native/icons/alarm-clock-check');
    expect(iconMap.get('XIcon')).toBe('lucide-react-native/icons/x');
    expect(iconMap.get('LucideX')).toBe('lucide-react-native/icons/x');
    expect(iconMap.has('createLucideIcon')).toBe(false);
    expect(iconMap.has('Icon')).toBe(false);
    expect(iconMap.has('LucideProvider')).toBe(false);
    expect(iconMap.has('useLucideContext')).toBe(false);
  });

  it('正确转换具名导入、别名导入、混合值与类型导入', () => {
    const output = transformWithPluginOnly(
      [
        "import { ArrowLeft, X as CloseIcon, RefreshCw } from 'lucide-react-native';",
        "import type { LucideIcon } from 'lucide-react-native';",
        "import { Check, type LucideProps, createLucideIcon } from 'lucide-react-native';",
        "import * as LucideAll from 'lucide-react-native';",
        "import 'lucide-react-native';",
        'export const _keep = [ArrowLeft, CloseIcon, RefreshCw, Check, createLucideIcon, LucideAll];',
        'export type _keepType = [LucideIcon, LucideProps];',
      ].join('\n'),
    );

    expect(output).toContain('import ArrowLeft from "lucide-react-native/icons/arrow-left";');
    expect(output).toContain('import CloseIcon from "lucide-react-native/icons/x";');
    expect(output).toContain('import RefreshCw from "lucide-react-native/icons/refresh-cw";');
    expect(output).toContain("import type { LucideIcon } from 'lucide-react-native';");
    expect(output).toContain('import Check from "lucide-react-native/icons/check";');
    expect(output).toContain('import { createLucideIcon } from "lucide-react-native";');
    expect(output).toContain('import type { LucideProps } from "lucide-react-native";');
    expect(output).toContain("import * as LucideAll from 'lucide-react-native';");
    expect(output).toContain("import 'lucide-react-native';");
  });

  it('正确处理非图标导出、别名图标与后缀变体', () => {
    const output = transformWithPluginOnly(
      [
        "import { AlarmCheck, XIcon, LucideSun, Icon, LucideProvider, useLucideContext } from 'lucide-react-native';",
        'export const _keep = [AlarmCheck, XIcon, LucideSun, Icon, LucideProvider, useLucideContext];',
      ].join('\n'),
    );

    expect(output).toContain('import AlarmCheck from "lucide-react-native/icons/alarm-clock-check";');
    expect(output).toContain('import XIcon from "lucide-react-native/icons/x";');
    expect(output).toContain('import LucideSun from "lucide-react-native/icons/sun";');
    expect(output).toContain(
      'import { Icon, LucideProvider, useLucideContext } from "lucide-react-native";',
    );
  });

  it('全仓 apps/mobile 所有 lucide-react-native 值导入目标模块均真实存在', () => {
    expect(lucideDir).not.toBeNull();
    const files: string[] = [];
    collectMobileSourceFiles(path.join(MOBILE_ROOT, 'app'), files);
    collectMobileSourceFiles(path.join(MOBILE_ROOT, 'src'), files);

    const subpathRe = /from\s+["'](lucide-react-native\/icons\/([a-z0-9-]+))["']/g;
    let totalFilesWithLucide = 0;
    let totalRewrittenImports = 0;

    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      if (!source.includes('lucide-react-native')) continue;
      totalFilesWithLucide += 1;

      const transformed = transformWithPluginOnly(source, file);
      const matches = [...transformed.matchAll(subpathRe)];
      for (const match of matches) {
        totalRewrittenImports += 1;
        const slug = match[2];
        const targetMjs = path.join(lucideDir!, 'dist', 'esm', 'icons', `${slug}.mjs`);
        expect(existsSync(targetMjs), `${file} -> ${match[1]}`).toBe(true);
        const iconSource = readFileSync(targetMjs, 'utf8');
        expect(iconSource, `${match[1]} should export default`).toMatch(/\bas\s+default\b/);
      }

      // 转换后不应再出现非 `import type` 的桶导入。
      const lines = transformed.split(/\r?\n/);
      for (const line of lines) {
        if (line.includes('from "lucide-react-native"') || line.includes("from 'lucide-react-native'")) {
          expect(line, `leftover barrel import in ${file}: ${line}`).toMatch(/^\s*import\s+type\s+/);
        }
      }
    }

    expect(totalFilesWithLucide).toBeGreaterThanOrEqual(15);
    expect(totalRewrittenImports).toBeGreaterThanOrEqual(30);
  });

  it('在完整 babel-preset-expo 配置下真实 transform 业务组件无报错', () => {
    const samples = [
      path.join(MOBILE_ROOT, 'src/components/BookDetailContent.tsx'),
      path.join(MOBILE_ROOT, 'src/components/BaizeTabBar.tsx'),
      path.join(MOBILE_ROOT, 'src/club/ClubTabView.tsx'),
    ];

    for (const file of samples) {
      const output = transformWithMobileConfig(file);
      expect(output.length).toBeGreaterThan(0);
      expect(output).toContain('lucide-react-native/icons/');
      expect(output).not.toMatch(/require\(["']lucide-react-native["']\)/);
      expect(output).not.toMatch(/from\s+["']lucide-react-native["']/);
    }
  });
});
