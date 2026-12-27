/**
 * Zero-dependency Babel plugin that rewrites named icon imports from
 * `lucide-react-native` to direct subpath default imports under
 * `lucide-react-native/icons/<slug>`.
 *
 * Why:
 * - Preserves source-level named imports (e.g. `import { ArrowLeft } from 'lucide-react-native'`)
 *   so existing source assertions and developer ergonomics stay untouched.
 * - Avoids pulling the 2,180+ icon barrel (`dist/esm/lucide-react-native.mjs`)
 *   into Metro/Hermes bundles.
 * - Builds an exact export map from `dist/esm/lucide-react-native.mjs` and
 *   verifies each target `.mjs` file exists on disk before rewriting, so
 *   aliases (`AlarmCheck`), suffixes (`XIcon`, `LucideX`), `import type`,
 *   namespace imports, and non-icon exports (`createLucideIcon`, `Icon`,
 *   `LucideProvider`, `useLucideContext`) are all handled safely.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LUCIDE_PKG = 'lucide-react-native';
const ICON_EXPORT_LINE_RE =
  /^export\s*\{([^}]+)\}\s*from\s*'\.\/icons\/([a-z0-9-]+)\.mjs';$/;
const DEFAULT_AS_RE = /^default\s+as\s+([A-Za-z0-9_]+)$/;

let cachedIconExportMap = null;

function resolveLucidePackageDir() {
  // Note: lucide-react-native's `exports` map does not expose `./package.json`,
  // so `require.resolve('lucide-react-native/package.json')` throws
  // ERR_PACKAGE_PATH_NOT_EXPORTED in Node. Walk up from `__dirname` and `cwd`
  // to locate `node_modules/lucide-react-native`, with `require.resolve` entry fallback.
  const searchRoots = [__dirname, process.cwd()];
  for (const startDir of searchRoots) {
    let dir = path.resolve(startDir);
    while (true) {
      const candidate = path.join(dir, 'node_modules', LUCIDE_PKG);
      const entry = path.join(candidate, 'dist', 'esm', 'lucide-react-native.mjs');
      if (fs.existsSync(entry)) {
        return candidate;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  try {
    const resolvedEntry = require.resolve(LUCIDE_PKG, { paths: searchRoots });
    // dist/cjs/lucide-react-native.js or dist/esm/lucide-react-native.mjs -> package root
    const packageDir = path.resolve(path.dirname(resolvedEntry), '..', '..');
    if (fs.existsSync(path.join(packageDir, 'dist', 'esm', 'lucide-react-native.mjs'))) {
      return packageDir;
    }
  } catch {
    // Fallback below returns null.
  }
  return null;
}

/**
 * Parse `dist/esm/lucide-react-native.mjs` into Map<exportName, subpath>.
 * Only entries whose target `dist/esm/icons/<slug>.mjs` file exists are included.
 */
function buildIconExportMap(packageDir = resolveLucidePackageDir()) {
  const map = new Map();
  if (!packageDir) {
    return map;
  }
  const esmEntry = path.join(packageDir, 'dist', 'esm', 'lucide-react-native.mjs');
  const iconsDir = path.join(packageDir, 'dist', 'esm', 'icons');
  if (!fs.existsSync(esmEntry) || !fs.existsSync(iconsDir)) {
    return map;
  }
  const source = fs.readFileSync(esmEntry, 'utf8');
  const lines = source.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const match = ICON_EXPORT_LINE_RE.exec(line);
    if (!match) {
      continue;
    }
    const specList = match[1];
    const slug = match[2];
    const targetFile = path.join(iconsDir, `${slug}.mjs`);
    if (!fs.existsSync(targetFile)) {
      continue;
    }
    const subpath = `${LUCIDE_PKG}/icons/${slug}`;
    for (const part of specList.split(',')) {
      const aliasMatch = DEFAULT_AS_RE.exec(part.trim());
      if (aliasMatch) {
        map.set(aliasMatch[1], subpath);
      }
    }
  }
  return map;
}

function getIconExportMap() {
  if (cachedIconExportMap === null) {
    cachedIconExportMap = buildIconExportMap();
  }
  return cachedIconExportMap;
}

function lucideBabelPlugin({ types: t }) {
  const iconMap = getIconExportMap();

  return {
    name: 'glint-lucide-on-demand-imports',
    visitor: {
      ImportDeclaration(nodePath) {
        const { node } = nodePath;
        if (node.source.value !== LUCIDE_PKG) {
          return;
        }
        if (node.importKind === 'type' || node.importKind === 'typeof') {
          return;
        }
        if (!node.specifiers || node.specifiers.length === 0) {
          return;
        }

        const rewritten = [];
        const remainingValue = [];
        const remainingType = [];

        for (const spec of node.specifiers) {
          if (spec.type === 'ImportSpecifier') {
            if (spec.importKind === 'type' || spec.importKind === 'typeof') {
              remainingType.push(spec);
              continue;
            }
            const importedName =
              spec.imported.type === 'Identifier'
                ? spec.imported.name
                : spec.imported.value;
            const subpath = iconMap.get(importedName);
            if (subpath) {
              rewritten.push(
                t.importDeclaration(
                  [t.importDefaultSpecifier(t.identifier(spec.local.name))],
                  t.stringLiteral(subpath),
                ),
              );
              continue;
            }
          }
          remainingValue.push(spec);
        }

        if (rewritten.length === 0) {
          return;
        }

        const replacements = [...rewritten];
        if (remainingValue.length > 0) {
          replacements.push(
            t.importDeclaration(remainingValue, t.stringLiteral(LUCIDE_PKG)),
          );
        }
        if (remainingType.length > 0) {
          const typeDecl = t.importDeclaration(
            remainingType.map((spec) =>
              t.importSpecifier(
                t.identifier(spec.local.name),
                spec.imported.type === 'Identifier'
                  ? t.identifier(spec.imported.name)
                  : t.stringLiteral(spec.imported.value),
              ),
            ),
            t.stringLiteral(LUCIDE_PKG),
          );
          typeDecl.importKind = 'type';
          replacements.push(typeDecl);
        }

        nodePath.replaceWithMultiple(replacements);
      },
    },
  };
}

lucideBabelPlugin.buildIconExportMap = buildIconExportMap;
lucideBabelPlugin.resolveLucidePackageDir = resolveLucidePackageDir;

module.exports = lucideBabelPlugin;
