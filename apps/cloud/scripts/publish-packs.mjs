#!/usr/bin/env node
/**
 * 云端书包一键批量发布 CLI（VAN-404）。
 *
 * 用法（仓库根目录）：
 *   npm run cloud:publish-packs
 *   npm run cloud:publish-packs -- --remote
 *   npm run cloud:publish-packs -- --api-url https://your-worker.workers.dev --admin-token <TOKEN>
 *
 * 模式：
 * - 默认（--local）：校验 _cloud_packs → 导出 <dir>/_dist → 灌入本地 D1（wrangler d1 execute --local）
 * - --remote：一键发布到线上生产 D1（glint-club-db）
 * - --api-url + --admin-token：通过 Admin HTTP 接口 PUT /api/v1/admin/packs/:packId 上传
 *
 * 可选参数：
 *   --dir <path>           指定云端书包源目录（默认 ../books/_cloud_packs）
 *   --pack <packId>        仅发布指定单本书包（可重复传或逗号分隔）
 *   --persist-to <dir>     透传给 wrangler d1 execute
 *   --export-only          仅全量校验并生成 <dir>/_dist/{manifest.json,packs/*.glint.json}
 *   --force                允许同版本重刷或显式覆盖（默认低于云端版本会拦截防降级）
 *
 * 硬性契约：
 * - 复用 @glint/core 的 parseAndNormalizeBookPack（warnings 必须为空）与 verifyEvidenceQuote（100% 命中）；
 * - D1 写入按 256KB 分块使用 X'<hex>' BLOB 字面量；SQL 文件内禁止 BEGIN TRANSACTION/COMMIT；
 * - 6 本《毛选》按 book-22 → book-27 顺序陈列：baseMs - i * 1000，且合并云端既有非同名条目；
 * - 写完立刻回读校验 size_bytes / http_etag / custom_metadata_json / 分块拼装 SHA-256 / manifest 顺序。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// 路径与常量
// ---------------------------------------------------------------------------

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_APP_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(CLOUD_APP_DIR, '..', '..');
const DEFAULT_PACKS_DIR = path.resolve(REPO_ROOT, '..', 'books', '_cloud_packs');
const DB_NAME = 'glint-club-db';
const D1_BOOK_PACK_CHUNK_SIZE_BYTES = 256 * 1024;
/**
 * SQLite / Cloudflare D1 单条 SQL 语句上限为 100,000 字节（超限报 SQLITE_TOOBIG）。
 * 256KB 分块的十六进制字面量约 524KB，因此将每个分块的 BLOB 按 40,000 字节（hex 80KB）
 * 分段，用首条 INSERT + 后续 `data = CAST(data || X'...' AS BLOB)` 在同一 .sql 文件内拼装，
 * 既保持 256KB chunk 契约，又确保每条语句均远低于 100KB 上限。
 */
const MAX_SQL_BLOB_BYTES_PER_STATEMENT = 40_000;
const MIGRATION_0004_PATH = path.join(CLOUD_APP_DIR, 'migrations', '0004_d1_book_packs.sql');
const PACK_ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
const IMPORT_STAT_KEYS = ['Total queries executed', 'Rows read', 'Rows written', 'Database size (MB)'];
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const CLOUD_MANIFEST_OBJECT_KEY = 'manifest.json';
const D1_REQUIRED_TABLES = ['d1_book_pack_objects', 'd1_book_pack_chunks'];

const EXIT_USAGE = 2;
const EXIT_FAILED = 1;

const USAGE = `用法：npm run cloud:publish-packs -- [options]

选项：
  --local                使用本地 D1（默认）
  --remote               发布到线上生产 D1（glint-club-db）
  --api-url <url>        Admin HTTP 上传模式（需同时传 --admin-token）
  --admin-token <token>  Admin Bearer Token（仅 --api-url 模式）
  --dir <path>           指定云端书包源目录（默认 ../books/_cloud_packs）
  --pack <packId>        仅发布指定单本书包（可重复传或逗号分隔）
  --persist-to <dir>     透传给 wrangler d1 execute
  --export-only          仅校验并导出 <dir>/_dist 静态镜像
  --force                允许同版本重刷或显式覆盖（跳过版本降级拦截）
  -h, --help             显示本帮助`;

class UsageError extends Error {}
class CliError extends Error {}
class VersionDowngradeError extends CliError {}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function formatBytes(bytes) {
  return Number(bytes).toLocaleString('en-US');
}

function formatChunkSizes(chunks) {
  return chunks.map((chunk) => chunk.byteLength).join(' + ');
}

function isSafePackId(packId) {
  return (
    typeof packId === 'string'
    && PACK_ID_PATTERN.test(packId)
    && packId !== '.'
    && !packId.includes('..')
  );
}

function resolveUserPath(value) {
  if (path.isAbsolute(value)) return path.normalize(value);
  const base = process.env.INIT_CWD || process.cwd();
  return path.resolve(base, value);
}

function chunkBytes(buf, chunkSize = D1_BOOK_PACK_CHUNK_SIZE_BYTES) {
  const count = Math.max(1, Math.ceil(buf.byteLength / chunkSize));
  const chunks = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * chunkSize;
    const end = Math.min(start + chunkSize, buf.byteLength);
    chunks.push(buf.subarray(start, end));
  }
  return chunks;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// @glint/core 加载（真实复用 schema / contentHash / evidence 校验）
// ---------------------------------------------------------------------------

let typeScriptResolveHooksRegistered = false;

function ensureTypeScriptResolveHooks() {
  if (typeScriptResolveHooksRegistered) return;
  typeScriptResolveHooksRegistered = true;
  // Node 24 可直接擦除 TS 类型运行 @glint/core 源码，但相对无扩展名导入需要补齐 .ts / /index.ts。
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (specifier.startsWith('.')) {
          for (const suffix of ['.ts', '/index.ts']) {
            try {
              return nextResolve(specifier + suffix, context);
            } catch {
              // 尝试下一个候选扩展名。
            }
          }
        }
        throw error;
      }
    },
  });
}

async function loadCoreValidators() {
  ensureTypeScriptResolveHooks();
  const bookPack = await import('@glint/core/book-pack');
  const evidenceVerifyUrl = pathToFileURL(
    path.join(REPO_ROOT, 'packages', 'core', 'src', 'evidence', 'verify.ts'),
  ).href;
  const evidenceVerify = await import(evidenceVerifyUrl);
  if (typeof bookPack.parseAndNormalizeBookPack !== 'function') {
    throw new CliError('无法加载 @glint/core/book-pack 的 parseAndNormalizeBookPack');
  }
  if (typeof evidenceVerify.verifyEvidenceQuote !== 'function') {
    throw new CliError('无法加载 @glint/core 的 verifyEvidenceQuote');
  }
  return {
    parseAndNormalizeBookPack: bookPack.parseAndNormalizeBookPack,
    verifyEvidenceQuote: evidenceVerify.verifyEvidenceQuote,
  };
}

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    mode: 'local',
    apiUrl: null,
    adminToken: null,
    dir: DEFAULT_PACKS_DIR,
    packs: [],
    persistTo: null,
    exportOnly: false,
    force: false,
    help: false,
  };
  let sawLocal = false;
  let sawRemote = false;
  let sawApiUrl = false;
  let sawPersistTo = false;

  function requireValue(flag, index) {
    if (index + 1 >= argv.length) {
      throw new UsageError(`${flag} 需要一个参数。`);
    }
    const value = argv[index + 1];
    if (value.startsWith('-')) {
      throw new UsageError(`${flag} 需要一个参数（不能以 - 开头）：${value}`);
    }
    return value;
  }

  function requireNonEmptyInline(flag, value) {
    if (value.length === 0) {
      throw new UsageError(`${flag} 需要一个非空参数。`);
    }
    return value;
  }

  function pushPacks(rawValue) {
    const parts = rawValue
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (parts.length === 0) {
      throw new UsageError('--pack 至少需要一个非空 packId。');
    }
    options.packs.push(...parts);
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--local') {
      sawLocal = true;
    } else if (arg === '--remote') {
      sawRemote = true;
    } else if (arg === '--api-url') {
      options.apiUrl = requireValue(arg, i);
      sawApiUrl = true;
      i += 1;
    } else if (arg.startsWith('--api-url=')) {
      options.apiUrl = requireNonEmptyInline('--api-url', arg.slice('--api-url='.length));
      sawApiUrl = true;
    } else if (arg === '--admin-token') {
      options.adminToken = requireValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--admin-token=')) {
      options.adminToken = arg.slice('--admin-token='.length);
    } else if (arg === '--dir') {
      options.dir = resolveUserPath(requireValue(arg, i));
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      options.dir = resolveUserPath(requireNonEmptyInline('--dir', arg.slice('--dir='.length)));
    } else if (arg === '--pack') {
      pushPacks(requireValue(arg, i));
      i += 1;
    } else if (arg.startsWith('--pack=')) {
      pushPacks(arg.slice('--pack='.length));
    } else if (arg === '--persist-to') {
      options.persistTo = resolveUserPath(requireValue(arg, i));
      sawPersistTo = true;
      i += 1;
    } else if (arg.startsWith('--persist-to=')) {
      options.persistTo = resolveUserPath(
        requireNonEmptyInline('--persist-to', arg.slice('--persist-to='.length)),
      );
      sawPersistTo = true;
    } else if (arg === '--export-only') {
      options.exportOnly = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new UsageError(`未知参数：${arg}`);
    }
  }

  options.mode = sawRemote ? 'remote' : 'local';

  if (sawLocal && sawRemote) {
    throw new UsageError('--local 与 --remote 不能同时使用。');
  }
  if (options.exportOnly && (sawRemote || sawApiUrl || sawPersistTo)) {
    throw new UsageError('--export-only 不能与 --remote / --api-url / --persist-to 同时使用。');
  }
  if (sawApiUrl && (sawLocal || sawRemote || sawPersistTo)) {
    throw new UsageError('--api-url 不能与 --local / --remote / --persist-to 同时使用。');
  }
  if (sawPersistTo && options.mode !== 'local') {
    throw new UsageError('--persist-to 仅允许配合 --local（或默认本地模式）使用。');
  }

  if (options.apiUrl !== null) {
    if (options.adminToken === null || options.adminToken.length === 0) {
      options.adminToken = process.env.GLINT_ADMIN_TOKEN?.trim() || null;
    }
    if (options.adminToken === null || options.adminToken.length === 0) {
      throw new UsageError('--api-url 需要同时提供 --admin-token（或设置 GLINT_ADMIN_TOKEN）。');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(options.apiUrl);
    } catch {
      throw new UsageError(`--api-url 不是合法 URL：${options.apiUrl}`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new UsageError(`--api-url 只支持 http/https：${options.apiUrl}`);
    }
    if (parsedUrl.protocol === 'http:' && !LOOPBACK_HOSTNAMES.has(parsedUrl.hostname)) {
      throw new UsageError(
        `--api-url 使用明文 http:// 仅允许回环主机（localhost / 127.0.0.1 / ::1）：${options.apiUrl}`,
      );
    }
    options.apiUrl = options.apiUrl.replace(/\/+$/, '');
  } else if (options.adminToken !== null && options.adminToken.length > 0) {
    throw new UsageError('--admin-token / GLINT_ADMIN_TOKEN 需要同时提供 --api-url。');
  }

  options.packs = [...new Set(options.packs)];
  for (const packId of options.packs) {
    if (!isSafePackId(packId)) {
      throw new UsageError(`非法 --pack 值：${packId}（仅允许 1-80 位字母数字与 ._-，禁止 .. 与单独的点号）`);
    }
  }

  return options;
}

// ---------------------------------------------------------------------------
// 源书包加载与前置质量校验
// ---------------------------------------------------------------------------

function collectPackFiles(dir, packFilter) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new CliError(`云端书包源目录不存在：${dir}`);
  }
  if (packFilter.length > 0) {
    return packFilter.map((packId) => {
      const filePath = path.join(dir, `${packId}.glint.json`);
      if (!existsSync(filePath)) {
        throw new CliError(`未找到指定书包文件：${filePath}`);
      }
      return filePath;
    });
  }
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.glint.json'))
    .map((entry) => path.join(dir, entry.name))
    .sort((a, b) => a.localeCompare(b));
  if (files.length === 0) {
    throw new CliError(`源目录下未找到任何 *.glint.json：${dir}`);
  }
  return files;
}

function resolveEvidenceCandidateText(pack, locator, fallbackChapterIndex) {
  const chapters = pack.chapters ?? [];
  if (locator !== undefined && locator !== null) {
    const chapter = chapters.find((entry) => entry.index === locator.chapterIndex);
    if (chapter === undefined) return null;
    const paragraph = chapter.paragraphs[locator.paragraphIndex];
    return typeof paragraph === 'string' ? paragraph : null;
  }
  if (typeof fallbackChapterIndex === 'number') {
    const chapter = chapters.find((entry) => entry.index === fallbackChapterIndex);
    if (chapter === undefined) return null;
    return chapter.paragraphs.join('\n');
  }
  if (chapters.length === 0) return null;
  return chapters.flatMap((chapter) => chapter.paragraphs).join('\n');
}

function validateEvidence(pack, verifyEvidenceQuote) {
  const failures = [];
  let questionCount = 0;
  let cardCount = 0;
  let inspirationCount = 0;

  for (const question of pack.questions) {
    questionCount += 1;
    const candidate = resolveEvidenceCandidateText(pack, question.evidenceLocator, question.chapterIndex);
    const result = candidate === null ? null : verifyEvidenceQuote(question.evidenceQuote, candidate);
    if (candidate === null || result?.verified !== true) {
      failures.push(
        `题目 ${question.id} 引文未命中对应段落（${result?.reason ?? 'missing_paragraph'}）`,
      );
    }
  }

  for (const card of pack.knowledgeCards) {
    if (card.evidenceQuote === undefined) continue;
    cardCount += 1;
    const candidate = resolveEvidenceCandidateText(pack, card.evidenceLocator, card.chapterIndex);
    const result = candidate === null ? null : verifyEvidenceQuote(card.evidenceQuote, candidate);
    if (candidate === null || result?.verified !== true) {
      failures.push(
        `知识卡 ${card.id} 引文未命中对应段落（${result?.reason ?? 'missing_paragraph'}）`,
      );
    }
  }

  for (const inspiration of pack.inspirations) {
    inspirationCount += 1;
    const candidate = resolveEvidenceCandidateText(pack, inspiration.evidenceLocator, inspiration.chapterIndex);
    const result = candidate === null ? null : verifyEvidenceQuote(inspiration.quote, candidate);
    if (candidate === null || result?.verified !== true) {
      failures.push(
        `灵感 ${inspiration.id} 引文未命中对应段落（${result?.reason ?? 'missing_paragraph'}）`,
      );
    }
  }

  if (failures.length > 0) {
    const preview = failures.slice(0, 8).join('；');
    const more = failures.length > 8 ? ` …（共 ${failures.length} 条）` : '';
    throw new CliError(`证据引文校验失败：${preview}${more}`);
  }

  return {
    questions: questionCount,
    cards: cardCount,
    inspirations: inspirationCount,
    total: questionCount + cardCount + inspirationCount,
  };
}

function validatePackFile(filePath, validators) {
  const fileName = path.basename(filePath);
  let rawBytes;
  try {
    rawBytes = readFileSync(filePath);
  } catch (error) {
    throw new CliError(`无法读取 ${filePath}：${error.message}`);
  }
  if (rawBytes.byteLength === 0) {
    throw new CliError(`${fileName} 为空文件。`);
  }
  if (rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
    throw new CliError(`${fileName} 含 UTF-8 BOM，请保存为无 BOM UTF-8。`);
  }

  let rawText;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    throw new CliError(`${fileName} 不是合法 UTF-8 文本。`);
  }

  let rawJson;
  try {
    rawJson = JSON.parse(rawText);
  } catch (error) {
    throw new CliError(`${fileName} JSON 解析失败：${error.message}`);
  }

  let parsed;
  try {
    parsed = validators.parseAndNormalizeBookPack(rawJson);
  } catch (error) {
    throw new CliError(`${fileName} 未通过 parseAndNormalizeBookPack：${error.message}`);
  }

  const { pack, warnings } = parsed;
  if (!isSafePackId(pack.packId)) {
    throw new CliError(
      `${fileName} 的 packId 非法：${pack.packId}（仅允许 1-80 位字母数字与 ._-，禁止 .. 与单独的点号）`,
    );
  }
  if (!Array.isArray(warnings) || warnings.length > 0) {
    const detail = (warnings ?? [])
      .slice(0, 8)
      .map((warning) => `${warning.kind}:${warning.id}:${warning.providedHash} -> ${warning.computedHash}`)
      .join('；');
    throw new CliError(`${fileName} 存在 ${warnings?.length ?? 0} 条 contentHash 告警，拒绝发布：${detail}`);
  }
  if (fileName !== `${pack.packId}.glint.json`) {
    throw new CliError(`文件名 ${fileName} 必须严格等于 ${pack.packId}.glint.json`);
  }

  const evidence = validateEvidence(pack, validators.verifyEvidenceQuote);

  const sha256 = sha256Hex(rawBytes);
  const etag = sha256.slice(0, 32);
  const httpEtag = `"${etag}"`;
  const objectiveQuestionCount = pack.questions.filter(
    (question) => question.type === 'single_choice' || question.type === 'true_false',
  ).length;

  const entryBase = {
    packId: pack.packId,
    packVersion: pack.packVersion,
    title: pack.book.title,
    author: pack.book.author,
    kind: pack.book.kind,
    subtitle: pack.book.subtitle ?? null,
    summary: pack.book.summary ?? null,
    cover: pack.book.cover ?? {},
    questionCount: pack.questions.length,
    objectiveQuestionCount,
    chapterCount: pack.chapters?.length ?? 0,
    cardCount: pack.knowledgeCards.length,
    sizeBytes: rawBytes.byteLength,
    sha256,
  };

  return {
    filePath,
    fileName,
    rawBytes,
    rawText,
    pack,
    entryBase,
    sha256,
    etag,
    httpEtag,
    evidence,
  };
}

// ---------------------------------------------------------------------------
// 清单合并与顺序契约（对齐 apps/cloud/src/packs.ts L197-199）
// ---------------------------------------------------------------------------

function compareManifestEntries(a, b) {
  return (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0) || a.packId.localeCompare(b.packId);
}

function assertUniquePackIds(validatedPacks) {
  const seen = new Map();
  for (const item of validatedPacks) {
    const packId = item.pack.packId;
    if (seen.has(packId)) {
      throw new CliError(`源目录存在重复 packId：${packId}（${seen.get(packId)} 与 ${item.filePath}）`);
    }
    seen.set(packId, item.filePath);
  }
}

function validateManifestShape(parsed, sourceLabel = 'manifest') {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`${sourceLabel} 格式非法：顶层必须是对象`);
  }
  if (!Array.isArray(parsed.packs)) {
    throw new CliError(`${sourceLabel} 格式非法：缺少 packs 数组`);
  }
  const seen = new Set();
  parsed.packs.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CliError(`${sourceLabel} 第 ${index} 项格式非法：必须是对象`);
    }
    if (typeof entry.packId !== 'string' || entry.packId.length === 0 || !isSafePackId(entry.packId)) {
      throw new CliError(`${sourceLabel} 第 ${index} 项 packId 非法：${JSON.stringify(entry.packId)}`);
    }
    if (!Number.isInteger(entry.packVersion) || entry.packVersion < 1) {
      throw new CliError(
        `${sourceLabel} 条目 ${entry.packId} 的 packVersion 非法（必须为正整数）：${JSON.stringify(entry.packVersion)}`,
      );
    }
    if (seen.has(entry.packId)) {
      throw new CliError(`${sourceLabel} 存在重复 packId：${entry.packId}`);
    }
    seen.add(entry.packId);
  });
  return parsed;
}

function buildItemsWithUpdatedAt(validatedPacks, baseMs, { existingManifest = null, incremental = false } = {}) {
  const existingValidated = existingManifest === null || existingManifest === undefined
    ? null
    : validateManifestShape(existingManifest, '既有 manifest');
  const existingByPackId = new Map(
    (existingValidated?.packs ?? []).map((entry) => [entry.packId, entry]),
  );
  return validatedPacks.map((item, index) => {
    const existing = existingByPackId.get(item.pack.packId);
    const preserveExistingSlot = incremental
      && existing !== undefined
      && typeof existing.updatedAtMs === 'number'
      && Number.isFinite(existing.updatedAtMs);
    return {
      ...item,
      entry: {
        ...item.entryBase,
        updatedAtMs: preserveExistingSlot ? existing.updatedAtMs : baseMs - index * 1000,
      },
    };
  });
}

function mergeManifest(existingManifest, items, { force, baseMs, httpMode = false }) {
  const existingValidated = existingManifest === null || existingManifest === undefined
    ? null
    : validateManifestShape(existingManifest, '既有 manifest');
  const existingPacks = existingValidated?.packs ?? [];
  const existingByPackId = new Map(existingPacks.map((entry) => [entry.packId, entry]));

  for (const item of items) {
    const existing = existingByPackId.get(item.pack.packId);
    if (existing !== undefined && item.pack.packVersion < existing.packVersion) {
      if (httpMode) {
        throw new CliError(
          `Admin HTTP 接口不支持强制降级：${item.pack.packId} 云端已有 v${existing.packVersion}，`
            + `本次为 v${item.pack.packVersion}；如需强制覆盖请使用 D1 模式（--local/--remote --force）或提高 packVersion。`,
        );
      }
      if (!force) {
        throw new VersionDowngradeError(
          `版本降级拦截：${item.pack.packId} 云端已有 v${existing.packVersion}，本次为 v${item.pack.packVersion}；`
            + '如确需覆盖请显式传 --force。',
        );
      }
    }
    if (
      existing !== undefined
      && item.pack.packVersion === existing.packVersion
      && typeof existing.sha256 === 'string'
      && existing.sha256.length > 0
      && typeof item.entry.sha256 === 'string'
      && item.entry.sha256.length > 0
      && existing.sha256 !== item.entry.sha256
    ) {
      if (httpMode) {
        throw new CliError(
          `Admin HTTP 接口禁止同版本覆盖异内容：${item.pack.packId} 云端已有 v${existing.packVersion}（${existing.sha256.slice(0, 12)}…），`
            + `本次摘要不同（${item.entry.sha256.slice(0, 12)}…）；请提高 packVersion 后再发布。`,
        );
      }
      if (!force) {
        throw new VersionDowngradeError(
          `同版本异内容拦截：${item.pack.packId} 云端已有 v${existing.packVersion}（${existing.sha256.slice(0, 12)}…），`
            + `本次摘要不同（${item.entry.sha256.slice(0, 12)}…）；请提高 packVersion，或如确需覆盖请显式传 --force。`,
        );
      }
    }
  }

  const incomingIds = new Set(items.map((item) => item.pack.packId));
  const retained = existingPacks.filter(
    (entry) => !incomingIds.has(entry.packId),
  );
  const mergedPacks = [...retained, ...items.map((item) => item.entry)].sort(compareManifestEntries);
  return { updatedAtMs: baseMs, packs: mergedPacks };
}

// ---------------------------------------------------------------------------
// wrangler 定位、执行与 JSON 提取
// ---------------------------------------------------------------------------

function resolveWranglerBin() {
  const candidates = [
    path.join(CLOUD_APP_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
    path.join(REPO_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findMatchingBracket(text, start) {
  const open = text[start];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 从 wrangler 输出中稳健提取 JSON（支持日志噪音与完整括号匹配）。 */
function extractJson(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // 继续扫描日志中的 JSON 片段。
  }
  for (let start = 0; start < trimmed.length; start += 1) {
    const ch = trimmed[start];
    if (ch !== '[' && ch !== '{') continue;
    const end = findMatchingBracket(trimmed, start);
    if (end === -1) continue;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      // 继续寻找下一个起点。
    }
  }
  return null;
}

function extractRows(parsed) {
  if (Array.isArray(parsed)) {
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      const entry = parsed[i];
      if (entry && Array.isArray(entry.results)) return entry.results;
    }
    return [];
  }
  if (parsed && Array.isArray(parsed.results)) return parsed.results;
  return [];
}

function normalizeWranglerEntries(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed !== null && typeof parsed === 'object') return [parsed];
  return [];
}

function hasImportStatKeys(entry) {
  return (
    entry !== null
    && typeof entry === 'object'
    && !Array.isArray(entry)
    && IMPORT_STAT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(entry, key))
  );
}

function isImportStatsEntry(entry) {
  return hasImportStatKeys(entry) && !Array.isArray(entry?.results) && !('success' in entry);
}

/**
 * 解析并校验 `wrangler d1 execute --command --json` 的 SELECT 查询结果。
 * 明确拒绝 Wrangler 4.172.1 `--remote --file` 走 D1 Import API 时返回的导入统计结构。
 */
function assertQueryResultRows(parsed) {
  const entries = normalizeWranglerEntries(parsed);
  if (entries.length === 0) {
    throw new CliError('wrangler 查询结果为空或不是合法 JSON 对象/数组。');
  }
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CliError('wrangler 查询结果条目格式非法：必须是对象。');
    }
    if (hasImportStatKeys(entry)) {
      throw new CliError(
        'wrangler 返回了 D1 Import 统计结构（如 "Total queries executed" / "Rows written"）而不是 SELECT 查询行；'
          + '只读查询必须使用 --command。',
      );
    }
    if (entry.success !== true) {
      throw new CliError(`wrangler 查询失败：success=${JSON.stringify(entry.success)}`);
    }
    if (!Array.isArray(entry.results)) {
      throw new CliError('wrangler 查询结果缺少 results 数组。');
    }
    for (const row of entry.results) {
      if (hasImportStatKeys(row)) {
        throw new CliError('wrangler 查询结果行中出现 D1 Import 统计键，拒绝作为查询数据使用。');
      }
    }
  }
  return entries[entries.length - 1].results;
}

function isValidDatabaseSizeValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return /^\d+(?:\.\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed));
  }
  return false;
}

function validateImportStatsRow(row, { requireAllKeys }) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    throw new CliError('wrangler Import 统计行格式非法：必须是对象。');
  }
  const integerKeys = ['Total queries executed', 'Rows read', 'Rows written'];
  if (requireAllKeys) {
    for (const key of integerKeys) {
      if (!Object.prototype.hasOwnProperty.call(row, key)) {
        throw new CliError(`wrangler 远端 Import 统计缺少必需字段：${key}`);
      }
    }
  }
  for (const key of integerKeys) {
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      const value = row[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new CliError(`wrangler Import 统计字段 ${key} 非有效数值：${JSON.stringify(value)}`);
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(row, 'Database size (MB)')) {
    const value = row['Database size (MB)'];
    if (!isValidDatabaseSizeValue(value)) {
      throw new CliError(`wrangler Import 统计字段 Database size (MB) 非有效数值/数值串：${JSON.stringify(value)}`);
    }
  }
}

/**
 * 解析并校验 `wrangler d1 execute --file --json` 的写入结果。
 * - `mode === 'remote'`：按 Wrangler 4.172.1 真实嵌套结构 `[{ success: true, results: [统计行], finalBookmark, meta }]` 严格校验；
 * - `mode === 'local'`：校验本地 `db.batch()` 逐语句 `{ success: true, results: [...] }`；
 * - `mode === null`：兼容直接单测调用，同时支持嵌套统计体、扁平统计体与逐语句结果（且要求含 `results` 数组）。
 */
function assertImportResult(parsed, mode = null) {
  const entries = normalizeWranglerEntries(parsed);
  if (entries.length === 0) {
    throw new CliError('wrangler 导入结果为空或不是合法 JSON 对象/数组。');
  }

  if (mode === 'remote') {
    if (entries.length !== 1) {
      throw new CliError(`wrangler 远端导入结果条目数异常（期望 1，实得 ${entries.length}）。`);
    }
    const entry = entries[0];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CliError('wrangler 远端导入结果格式非法：必须是对象。');
    }
    if (entry.success !== true) {
      throw new CliError(`wrangler 远端导入失败：success=${JSON.stringify(entry.success)}`);
    }
    if (!Array.isArray(entry.results) || entry.results.length !== 1) {
      throw new CliError('wrangler 远端导入结果缺少单项统计行（results 长度必须为 1）。');
    }
    validateImportStatsRow(entry.results[0], { requireAllKeys: true });
    return { kind: 'stats', entries };
  }

  if (mode === 'local') {
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new CliError('wrangler 本地导入结果条目格式非法：必须是对象。');
      }
      if (hasImportStatKeys(entry)) {
        throw new CliError('wrangler 本地导入意外返回了远端 Import 统计对象。');
      }
      if (entry.success !== true) {
        throw new CliError(`wrangler 本地导入失败：success=${JSON.stringify(entry.success)}`);
      }
      if (!Array.isArray(entry.results)) {
        throw new CliError('wrangler 本地导入结果缺少 results 数组。');
      }
    }
    return { kind: 'results', entries };
  }

  // 未显式指定 mode：优先识别 Wrangler 4.172.1 嵌套远端统计响应。
  if (
    entries.length === 1
    && entries[0] !== null
    && typeof entries[0] === 'object'
    && !Array.isArray(entries[0])
    && entries[0].success === true
    && Array.isArray(entries[0].results)
    && entries[0].results.length === 1
    && hasImportStatKeys(entries[0].results[0])
  ) {
    validateImportStatsRow(entries[0].results[0], { requireAllKeys: true });
    return { kind: 'stats', entries };
  }

  const statsEntries = entries.filter((entry) => isImportStatsEntry(entry));
  if (statsEntries.length > 0) {
    if (statsEntries.length !== entries.length) {
      throw new CliError('wrangler 导入结果混合了 D1 Import 统计对象与语句结果，无法确认写入成功。');
    }
    for (const entry of statsEntries) {
      validateImportStatsRow(entry, { requireAllKeys: false });
    }
    return { kind: 'stats', entries };
  }

  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CliError('wrangler 导入结果条目格式非法：必须是对象。');
    }
    if (entry.success !== true) {
      throw new CliError(`wrangler 导入失败：success=${JSON.stringify(entry.success)}`);
    }
    if (!Array.isArray(entry.results)) {
      throw new CliError('wrangler 导入结果缺少 results 数组。');
    }
  }
  return { kind: 'results', entries };
}

function invokeWrangler(args) {
  const wranglerBin = resolveWranglerBin();
  if (wranglerBin === null) {
    throw new CliError('未找到 wrangler（node_modules/wrangler/bin/wrangler.js）。请先 npm install。');
  }
  const result = spawnSync(process.execPath, [wranglerBin, ...args], {
    cwd: CLOUD_APP_DIR,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: 'false',
      NO_UPDATE_NOTIFIER: '1',
      CI: '1',
    },
  });

  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (result.error !== undefined) {
    throw new CliError(`无法启动 wrangler：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new CliError(
      `wrangler d1 execute 退出码 ${result.status}：\n${(stderr || stdout).slice(0, 4000)}`,
    );
  }
  const parsed = extractJson(stdout);
  if (parsed === null) {
    throw new CliError(`无法从 wrangler 输出中提取 JSON：\n${stdout.slice(0, 2000)}`);
  }
  return { parsed, stdout, stderr };
}

/** 只读 SELECT 统一走 `--command`（D1 Query API，本地/远端均返回真实结果行）。 */
function runD1Query({ sql, mode, persistTo }) {
  const trimmed = String(sql ?? '').trim();
  if (!/^SELECT\b/i.test(trimmed)) {
    throw new CliError('runD1Query 仅允许执行只读 SELECT 语句。');
  }
  const args = ['d1', 'execute', DB_NAME, mode === 'remote' ? '--remote' : '--local', '--json'];
  if (persistTo !== null && persistTo !== undefined) {
    args.push('--persist-to', persistTo);
  }
  args.push('--command', trimmed);
  const { parsed } = invokeWrangler(args);
  return assertQueryResultRows(parsed);
}

/** 写入（建表 / 批量导入）通过临时 `.sql` 文件走 `--file`。 */
function runD1Import({ sql, mode, persistTo }) {
  const args = ['d1', 'execute', DB_NAME, mode === 'remote' ? '--remote' : '--local', '--json'];
  if (persistTo !== null && persistTo !== undefined) {
    args.push('--persist-to', persistTo);
  }
  args.push('--file');

  const tempDir = mkdtempSync(path.join(tmpdir(), 'glint-publish-packs-'));
  const sqlFile = path.join(tempDir, 'statement.sql');
  try {
    writeFileSync(sqlFile, sql, 'utf8');
    args.push(sqlFile);
    const { parsed } = invokeWrangler(args);
    const result = assertImportResult(parsed, mode);
    return result;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// D1 SQL 构造、读取 manifest 与写入
// ---------------------------------------------------------------------------

function buildChunkStatements(objectKey, chunkIndex, chunk) {
  const parts = [];
  for (let offset = 0; offset < chunk.byteLength; offset += MAX_SQL_BLOB_BYTES_PER_STATEMENT) {
    parts.push(chunk.subarray(offset, Math.min(offset + MAX_SQL_BLOB_BYTES_PER_STATEMENT, chunk.byteLength)));
  }
  if (parts.length === 0) {
    // 空对象仍保留 1 个 0 字节分块（与 D1BookPackStore.put 的不变式一致）。
    return [
      `INSERT OR REPLACE INTO d1_book_pack_chunks (object_key, chunk_index, data) `
        + `VALUES (${sqlLiteral(objectKey)}, ${chunkIndex}, X'');`,
    ];
  }
  const statements = [
    `INSERT OR REPLACE INTO d1_book_pack_chunks (object_key, chunk_index, data) `
      + `VALUES (${sqlLiteral(objectKey)}, ${chunkIndex}, X'${parts[0].toString('hex')}');`,
  ];
  for (let index = 1; index < parts.length; index += 1) {
    statements.push(
      `UPDATE d1_book_pack_chunks SET data = CAST(data || X'${parts[index].toString('hex')}' AS BLOB) `
        + `WHERE object_key = ${sqlLiteral(objectKey)} AND chunk_index = ${chunkIndex};`,
    );
  }
  return statements;
}

function buildObjectSql({ objectKey, rawBytes, httpEtag, customMetadataJson, updatedAtMs }) {
  const chunks = chunkBytes(rawBytes);
  const lines = [
    `DELETE FROM d1_book_pack_chunks WHERE object_key = ${sqlLiteral(objectKey)};`,
    `INSERT OR REPLACE INTO d1_book_pack_objects (object_key, size_bytes, http_etag, custom_metadata_json, updated_at_ms) `
      + `VALUES (${sqlLiteral(objectKey)}, ${rawBytes.byteLength}, ${sqlLiteral(httpEtag)}, ${sqlLiteral(customMetadataJson)}, ${updatedAtMs});`,
  ];
  chunks.forEach((chunk, index) => {
    lines.push(...buildChunkStatements(objectKey, index, chunk));
  });
  return `${lines.join('\n')}\n`;
}

function buildManifestObject(mergedManifest, baseMs) {
  const bytes = Buffer.from(JSON.stringify(mergedManifest), 'utf8');
  const sha256 = sha256Hex(bytes);
  const httpEtag = `"${sha256.slice(0, 32)}"`;
  const sql = buildObjectSql({
    objectKey: CLOUD_MANIFEST_OBJECT_KEY,
    rawBytes: bytes,
    httpEtag,
    customMetadataJson: '{}',
    updatedAtMs: baseMs,
  });
  return { bytes, sha256, httpEtag, sql };
}

function buildBatchSql({ items, mergedManifest, baseMs }) {
  const blocks = [];
  for (const item of items) {
    const objectKey = `packs/${item.pack.packId}.glint.json`;
    const customMetadataJson = JSON.stringify({
      packId: item.pack.packId,
      packVersion: String(item.pack.packVersion),
      sha256: item.sha256,
    });
    blocks.push(
      buildObjectSql({
        objectKey,
        rawBytes: item.rawBytes,
        httpEtag: item.httpEtag,
        customMetadataJson,
        updatedAtMs: item.entry.updatedAtMs,
      }),
    );
  }
  blocks.push(buildManifestObject(mergedManifest, baseMs).sql);
  return blocks.join('\n');
}

function ensureLocalTables(mode, persistTo) {
  if (mode !== 'local') return;
  let createSql;
  try {
    createSql = readFileSync(MIGRATION_0004_PATH, 'utf8');
  } catch (error) {
    throw new CliError(`无法读取 ${MIGRATION_0004_PATH}：${error.message}`);
  }
  runD1Import({ sql: createSql, mode, persistTo });
}

function assertD1PackTables(mode, persistTo) {
  const rows = runD1Query({
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('d1_book_pack_objects', 'd1_book_pack_chunks');",
    mode,
    persistTo,
  });
  const present = new Set(rows.map((row) => String(row?.name ?? '')));
  const missing = D1_REQUIRED_TABLES.filter((name) => !present.has(name));
  if (missing.length > 0) {
    throw new CliError(
      `远端 D1 缺少书包数据表：${missing.join(', ')}。请先执行：wrangler d1 migrations apply ${DB_NAME} --remote`,
    );
  }
}

function readD1ObjectByKey({ objectKey, mode, persistTo }) {
  const metaRows = runD1Query({
    sql: `SELECT size_bytes, http_etag, custom_metadata_json, updated_at_ms FROM d1_book_pack_objects WHERE object_key = ${sqlLiteral(objectKey)};`,
    mode,
    persistTo,
  });
  if (metaRows.length === 0) return null;
  if (metaRows.length !== 1) {
    throw new CliError(`D1 对象 ${objectKey} 元数据行数量异常：${metaRows.length}`);
  }
  const metaRow = metaRows[0];
  const sizeBytes = Number(metaRow.size_bytes);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new CliError(`D1 对象 ${objectKey} 的 size_bytes 非法：${metaRow.size_bytes}`);
  }
  if (typeof metaRow.http_etag !== 'string') {
    throw new CliError(`D1 对象 ${objectKey} 的 http_etag 非法`);
  }
  if (typeof metaRow.custom_metadata_json !== 'string') {
    throw new CliError(`D1 对象 ${objectKey} 的 custom_metadata_json 非法`);
  }
  const updatedAtMs = Number(metaRow.updated_at_ms);
  if (!Number.isFinite(updatedAtMs)) {
    throw new CliError(`D1 对象 ${objectKey} 的 updated_at_ms 非法：${metaRow.updated_at_ms}`);
  }

  const chunkIndexRows = runD1Query({
    sql: `SELECT chunk_index, length(data) AS chunk_bytes FROM d1_book_pack_chunks WHERE object_key = ${sqlLiteral(objectKey)} ORDER BY chunk_index ASC;`,
    mode,
    persistTo,
  });
  if (chunkIndexRows.length === 0) {
    throw new CliError(`D1 对象 ${objectKey} 缺少分块数据（至少应有 1 个分块）。`);
  }
  const chunkSizes = [];
  let totalBytes = 0;
  chunkIndexRows.forEach((row, index) => {
    const chunkIndex = Number(row.chunk_index);
    if (chunkIndex !== index) {
      throw new CliError(`D1 对象 ${objectKey} 分块序号不连续（期望 ${index}，实得 ${row.chunk_index}）`);
    }
    const chunkBytesLength = Number(row.chunk_bytes);
    if (
      !Number.isSafeInteger(chunkBytesLength)
      || chunkBytesLength < 0
      || chunkBytesLength > D1_BOOK_PACK_CHUNK_SIZE_BYTES
    ) {
      throw new CliError(`D1 对象 ${objectKey} 分块 ${index} 大小非法：${row.chunk_bytes}`);
    }
    chunkSizes.push(chunkBytesLength);
    totalBytes += chunkBytesLength;
  });
  if (totalBytes !== sizeBytes) {
    throw new CliError(
      `D1 对象 ${objectKey} 分块总字节数与 size_bytes 不一致：期望 ${sizeBytes}，实得 ${totalBytes}`,
    );
  }

  const parts = [];
  for (let index = 0; index < chunkSizes.length; index += 1) {
    const rows = runD1Query({
      sql: `SELECT hex(data) AS data_hex FROM d1_book_pack_chunks WHERE object_key = ${sqlLiteral(objectKey)} AND chunk_index = ${index};`,
      mode,
      persistTo,
    });
    if (rows.length !== 1) {
      throw new CliError(`D1 对象 ${objectKey} 分块 ${index} 查询结果行数异常：${rows.length}`);
    }
    const hex = String(rows[0].data_hex ?? '');
    if (hex.length !== chunkSizes[index] * 2) {
      throw new CliError(`D1 对象 ${objectKey} 分块 ${index} hex 长度与字节数不符`);
    }
    const part = Buffer.from(hex, 'hex');
    if (part.byteLength !== chunkSizes[index]) {
      throw new CliError(`D1 对象 ${objectKey} 分块 ${index} 解码字节数不符`);
    }
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  if (bytes.byteLength !== sizeBytes) {
    throw new CliError(
      `D1 对象 ${objectKey} 拼装总字节数不一致：期望 ${sizeBytes}，实得 ${bytes.byteLength}`,
    );
  }
  return {
    objectKey,
    bytes,
    chunkSizes,
    sha256: sha256Hex(bytes),
    meta: {
      sizeBytes,
      httpEtag: metaRow.http_etag,
      customMetadataJson: metaRow.custom_metadata_json,
      updatedAtMs,
    },
  };
}

function readD1Manifest(mode, persistTo) {
  const obj = readD1ObjectByKey({ objectKey: CLOUD_MANIFEST_OBJECT_KEY, mode, persistTo });
  if (obj === null) return null;
  const expectedEtag = `"${obj.sha256.slice(0, 32)}"`;
  if (obj.meta.httpEtag !== expectedEtag) {
    throw new CliError(
      `D1 现有 manifest.json 的 http_etag 与内容 SHA-256 前 32 位不一致：期望 ${expectedEtag}，实得 ${obj.meta.httpEtag}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(obj.bytes.toString('utf8'));
  } catch (error) {
    throw new CliError(`D1 现有 manifest.json 解析失败：${error.message}`);
  }
  return validateManifestShape(parsed, 'D1 现有 manifest.json');
}

function publishToD1({ items, mergedManifest, baseMs, mode, persistTo }) {
  const manifestObject = buildManifestObject(mergedManifest, baseMs);
  const sql = buildBatchSql({ items, mergedManifest, baseMs });

  for (const item of items) {
    const chunks = chunkBytes(item.rawBytes);
    console.log(
      `[write] ${item.pack.packId} v${item.pack.packVersion} | ${chunks.length} chunk(s)`
        + ` (${formatChunkSizes(chunks)}) | ${formatBytes(item.rawBytes.byteLength)} B`,
    );
  }
  console.log(
    `[write] manifest.json | ${chunkBytes(manifestObject.bytes).length} chunk(s) | ${formatBytes(manifestObject.bytes.byteLength)} B`,
  );
  console.log(
    `[write] 批量单文件导入：${items.length + 1} 个对象 / ${formatBytes(Buffer.byteLength(sql, 'utf8'))} 字节 SQL`
      + '（单次提交，无显式 BEGIN/COMMIT）',
  );
  runD1Import({ sql, mode, persistTo });
  return {
    manifestBytes: manifestObject.bytes,
    manifestSha256: manifestObject.sha256,
    manifestHttpEtag: manifestObject.httpEtag,
  };
}

function verifyD1Write({ items, expectedManifestBytes, expectedManifestHttpEtag, baseMs, mode, persistTo }) {
  console.log('[verify] D1 回读核验：');
  for (const item of items) {
    const objectKey = `packs/${item.pack.packId}.glint.json`;
    const obj = readD1ObjectByKey({ objectKey, mode, persistTo });
    if (obj === null) {
      throw new CliError(`D1 回读缺少对象行：${objectKey}`);
    }
    if (obj.meta.sizeBytes !== item.rawBytes.byteLength) {
      throw new CliError(
        `D1 回读 ${objectKey} size_bytes 不一致：期望 ${item.rawBytes.byteLength}，实得 ${obj.meta.sizeBytes}`,
      );
    }
    if (obj.meta.httpEtag !== item.httpEtag) {
      throw new CliError(
        `D1 回读 ${objectKey} http_etag 不一致：期望 ${item.httpEtag}，实得 ${obj.meta.httpEtag}`,
      );
    }
    let parsedMeta;
    try {
      parsedMeta = JSON.parse(obj.meta.customMetadataJson);
    } catch {
      throw new CliError(`D1 回读 ${objectKey} custom_metadata_json 非合法 JSON`);
    }
    if (
      parsedMeta === null
      || typeof parsedMeta !== 'object'
      || parsedMeta.packId !== item.pack.packId
      || String(parsedMeta.packVersion) !== String(item.pack.packVersion)
      || parsedMeta.sha256 !== item.sha256
    ) {
      throw new CliError(
        `D1 回读 ${objectKey} custom_metadata_json 不一致：期望 `
          + `${JSON.stringify({ packId: item.pack.packId, packVersion: String(item.pack.packVersion), sha256: item.sha256 })}，`
          + `实得 ${obj.meta.customMetadataJson}`,
      );
    }
    if (obj.sha256 !== item.sha256) {
      throw new CliError(
        `D1 回读 ${item.pack.packId} 拼装 SHA-256 不一致：期望 ${item.sha256}，实得 ${obj.sha256}`,
      );
    }
    if (!obj.bytes.equals(item.rawBytes)) {
      throw new CliError(`D1 回读 ${item.pack.packId} 拼装字节与源文件不一致`);
    }
    const chunkLabel = `${obj.chunkSizes.length} chunk${obj.chunkSizes.length > 1 ? 's' : ''} (${obj.chunkSizes.join(' + ')})`;
    console.log(
      `  [ok] ${item.pack.packId} v${item.pack.packVersion} | ${chunkLabel} | ${formatBytes(item.rawBytes.byteLength)} B | sha256=${obj.sha256}`,
    );
  }

  // manifest.json 整份全量核验：字节、ETag、custom_metadata_json 与 updated_at_ms 严格等值。
  const manifestObj = readD1ObjectByKey({ objectKey: CLOUD_MANIFEST_OBJECT_KEY, mode, persistTo });
  if (manifestObj === null) {
    throw new CliError('D1 回读缺少 manifest.json 对象行');
  }
  if (manifestObj.meta.sizeBytes !== expectedManifestBytes.byteLength) {
    throw new CliError(
      `D1 回读 manifest.json 总字节数不一致：期望 ${expectedManifestBytes.byteLength}，实得 ${manifestObj.meta.sizeBytes}`,
    );
  }
  if (!manifestObj.bytes.equals(expectedManifestBytes)) {
    throw new CliError('D1 回读 manifest.json 内容与本次提交构造不一致（历史条目可能丢失或顺序漂移）');
  }
  if (manifestObj.meta.httpEtag !== expectedManifestHttpEtag) {
    throw new CliError(
      `D1 回读 manifest.json http_etag 不一致：期望 ${expectedManifestHttpEtag}，实得 ${manifestObj.meta.httpEtag}`,
    );
  }
  if (manifestObj.meta.customMetadataJson !== '{}') {
    throw new CliError(
      `D1 回读 manifest.json custom_metadata_json 必须为 '{}'，实得 ${manifestObj.meta.customMetadataJson}`,
    );
  }
  if (manifestObj.meta.updatedAtMs !== baseMs) {
    throw new CliError(
      `D1 回读 manifest.json updated_at_ms 不一致：期望 ${baseMs}，实得 ${manifestObj.meta.updatedAtMs}`,
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestObj.bytes.toString('utf8'));
  } catch (error) {
    throw new CliError(`D1 回读 manifest.json 解析失败：${error.message}`);
  }
  validateManifestShape(manifest, 'D1 回读 manifest.json');

  // manifestObj.bytes.equals(expectedManifestBytes) 已严格覆盖整份清单顺序与全部历史条目；
  // 此处逐本核对本次写入条目的核心元数据字段作为双重保险。
  const byPackId = new Map(manifest.packs.map((entry) => [entry.packId, entry]));
  for (const item of items) {
    const entry = byPackId.get(item.pack.packId);
    if (
      entry === undefined
      || entry.sizeBytes !== item.rawBytes.byteLength
      || entry.sha256 !== item.sha256
      || entry.objectiveQuestionCount !== item.entry.objectiveQuestionCount
      || entry.packVersion !== item.pack.packVersion
      || entry.updatedAtMs !== item.entry.updatedAtMs
    ) {
      throw new CliError(`D1 manifest 条目与预期不一致：${item.pack.packId}`);
    }
  }
  console.log(
    `  [ok] manifest.json | ${manifestObj.chunkSizes.length} chunk${manifestObj.chunkSizes.length > 1 ? 's' : ''}`
      + ` (${manifestObj.chunkSizes.join(' + ')}) | ${formatBytes(manifestObj.bytes.byteLength)} B`
      + ` | sha256=${manifestObj.sha256}`,
  );

  return manifest;
}

// ---------------------------------------------------------------------------
// 静态 _dist 镜像导出
// ---------------------------------------------------------------------------

function readExistingDistManifest(distDir) {
  const manifestPath = path.join(distDir, 'manifest.json');
  if (!existsSync(manifestPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new CliError(`既有 _dist/manifest.json 解析失败：${error.message}`);
  }
  return validateManifestShape(parsed, '既有 _dist/manifest.json');
}

function assertMirrorManifestEntriesMetadata(manifest, sourceLabel = 'manifest') {
  for (const entry of manifest.packs) {
    if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
      throw new CliError(
        `${sourceLabel} 条目 ${entry.packId} 缺少合法 sizeBytes：${JSON.stringify(entry.sizeBytes)}`,
      );
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
      throw new CliError(
        `${sourceLabel} 条目 ${entry.packId} 缺少合法 64 位 sha256：${JSON.stringify(entry.sha256)}`,
      );
    }
  }
}

function verifyPackCandidateBytes(bytes, entry) {
  if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
    return `manifest 缺少合法 sizeBytes（${JSON.stringify(entry.sizeBytes)}）`;
  }
  if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
    return `manifest 缺少合法 sha256（${JSON.stringify(entry.sha256)}）`;
  }
  if (bytes.byteLength !== entry.sizeBytes) {
    return `sizeBytes 不一致（期望 ${entry.sizeBytes}，实得 ${bytes.byteLength}）`;
  }
  const sha = sha256Hex(bytes);
  if (sha !== entry.sha256) {
    return `sha256 不一致（期望 ${entry.sha256}，实得 ${sha}）`;
  }
  return null;
}

async function writeDistMirror({
  distDir,
  manifest,
  items,
  sourceDir = null,
  mode = null,
  persistTo = null,
  apiUrl = null,
  adminToken = null,
}) {
  validateManifestShape(manifest, '待导出 _dist manifest');
  assertMirrorManifestEntriesMetadata(manifest, '待导出 _dist manifest');
  const existingDistPacksDir = path.join(distDir, 'packs');
  const parentDir = path.dirname(distDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(path.join(parentDir, '.glint-dist-stage-'));
  const stagePacksDir = path.join(stageDir, 'packs');
  const itemByPackId = new Map(items.map((item) => [item.pack.packId, item]));

  try {
    mkdirSync(stagePacksDir, { recursive: true });

    for (const entry of manifest.packs) {
      const packId = entry.packId;
      const item = itemByPackId.get(packId);
      let bytes = null;
      if (item !== undefined) {
        const mismatch = verifyPackCandidateBytes(item.rawBytes, entry);
        if (mismatch !== null) {
          throw new CliError(`_dist 镜像条目 ${packId} 与本次源文件不一致：${mismatch}`);
        }
        bytes = item.rawBytes;
      } else {
        const reasons = [];
        const tryCandidateFile = (label, filePath) => {
          if (bytes !== null || !existsSync(filePath)) return;
          try {
            const candidateBytes = readFileSync(filePath);
            const mismatch = verifyPackCandidateBytes(candidateBytes, entry);
            if (mismatch === null) {
              bytes = candidateBytes;
            } else {
              reasons.push(`${label}: ${mismatch}`);
            }
          } catch (error) {
            reasons.push(`${label}: 读取失败 ${error.message}`);
          }
        };
        if (sourceDir !== null) {
          tryCandidateFile('源目录', path.join(sourceDir, `${packId}.glint.json`));
        }
        tryCandidateFile('既有 _dist', path.join(existingDistPacksDir, `${packId}.glint.json`));

        if (bytes === null && mode !== null) {
          try {
            const obj = readD1ObjectByKey({ objectKey: `packs/${packId}.glint.json`, mode, persistTo });
            if (obj === null) {
              reasons.push('D1: 对象不存在');
            } else {
              const mismatch = verifyPackCandidateBytes(obj.bytes, entry);
              if (mismatch === null) bytes = obj.bytes;
              else reasons.push(`D1: ${mismatch}`);
            }
          } catch (error) {
            reasons.push(`D1: ${error.message}`);
          }
        }

        if (bytes === null && apiUrl !== null) {
          const packUrl = `${apiUrl}/api/v1/packs/${encodeURIComponent(packId)}`;
          try {
            const res = await fetch(packUrl, {
              headers: { authorization: `Bearer ${adminToken}` },
            });
            if (!res.ok) {
              const text = await res.text().catch(() => '');
              reasons.push(`HTTP GET ${packUrl}: HTTP ${res.status} ${text.slice(0, 200)}`);
            } else {
              const candidateBytes = Buffer.from(await res.arrayBuffer());
              const mismatch = verifyPackCandidateBytes(candidateBytes, entry);
              if (mismatch === null) bytes = candidateBytes;
              else reasons.push(`HTTP GET ${packUrl}: ${mismatch}`);
            }
          } catch (error) {
            reasons.push(`HTTP GET ${packUrl}: ${error.message}`);
          }
        }

        if (bytes === null) {
          throw new CliError(
            `无法补齐 _dist 历史书包 ${packId}（拒绝生成残缺镜像）：${reasons.join('；') || '无可用来源'}`,
          );
        }
      }
      writeFileSync(path.join(stagePacksDir, `${packId}.glint.json`), bytes);
    }

    // 暂存目录内逐项复核：文件存在、字节长度与 SHA-256 与 manifest 条目 100% 一致后才切换正式 _dist。
    for (const entry of manifest.packs) {
      const filePath = path.join(stagePacksDir, `${entry.packId}.glint.json`);
      if (!existsSync(filePath)) {
        throw new CliError(`_dist 镜像缺少书包文件：${entry.packId}`);
      }
      const mismatch = verifyPackCandidateBytes(readFileSync(filePath), entry);
      if (mismatch !== null) {
        throw new CliError(`_dist 镜像自检失败 ${entry.packId}：${mismatch}`);
      }
    }

    writeFileSync(
      path.join(stageDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    // 整目录原子/可恢复替换：仅当暂存镜像 100% 校验通过后才切换正式 _dist，避免失败时破坏旧镜像。
    if (existsSync(distDir)) {
      const backupDir = path.join(
        parentDir,
        `.glint-dist-backup-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      );
      renameSync(distDir, backupDir);
      try {
        renameSync(stageDir, distDir);
      } catch (swapError) {
        try {
          if (!existsSync(distDir) && existsSync(backupDir)) {
            renameSync(backupDir, distDir);
          }
        } catch {
          // 回滚尽力而为，向外抛出原始切换错误。
        }
        throw new CliError(`切换 _dist 镜像目录失败（已尝试恢复旧镜像）：${swapError.message}`);
      }
      rmSync(backupDir, { recursive: true, force: true });
    } else {
      renameSync(stageDir, distDir);
    }

    console.log(
      `[dist] 已导出静态镜像：${path.join(distDir, 'manifest.json')}（${manifest.packs.length} 个书包文件，SHA-256 全部校验通过）`,
    );
  } finally {
    if (existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

function printManifestSummary(manifest) {
  console.log(`[manifest] 最终顺序（共 ${manifest.packs.length} 项，updatedAtMs=${manifest.updatedAtMs}）：`);
  manifest.packs.forEach((entry, index) => {
    const objective = entry.objectiveQuestionCount ?? 0;
    console.log(
      `  ${index}. ${entry.packId} v${entry.packVersion} | ${entry.chapterCount} 章 | `
        + `${entry.questionCount} 题（${objective} 客观） | ${formatBytes(entry.sizeBytes)} B`,
    );
  });
}

// ---------------------------------------------------------------------------
// Admin HTTP 模式
// ---------------------------------------------------------------------------

async function fetchCloudManifest(apiUrl, adminToken) {
  const res = await fetch(`${apiUrl}/api/v1/packs/manifest`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new CliError(`拉取云端 manifest 失败：HTTP ${res.status} ${text.slice(0, 500)}`);
  }
  let body;
  try {
    body = await res.json();
  } catch (error) {
    throw new CliError(`云端 manifest 响应不是合法 JSON：${error.message}`);
  }
  validateManifestShape(body, '云端 manifest');
  return { updatedAtMs: typeof body.updatedAtMs === 'number' ? body.updatedAtMs : null, packs: body.packs };
}

function formatIdList(ids) {
  return ids.length === 0 ? '（无）' : ids.join(', ');
}

async function publishViaHttp({ items, apiUrl, adminToken }) {
  // 逆序上传（book-27 最先，book-22 最后）并间隔 >= 5ms，使云端 updatedAtMs 自然形成正序陈列。
  const reversed = [...items].reverse();
  const submitted = [];
  for (let index = 0; index < reversed.length; index += 1) {
    const item = reversed[index];
    const notSent = reversed.slice(index + 1).map((pending) => pending.pack.packId);
    const progressDetail = `已确认提交：${formatIdList(submitted)}；当前失败（状态未知）：${item.pack.packId}；尚未发送：${formatIdList(notSent)}`;
    const url = `${apiUrl}/api/v1/admin/packs/${encodeURIComponent(item.pack.packId)}`;
    let res;
    try {
      res = await fetch(url, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: `Bearer ${adminToken}`,
        },
        body: item.rawBytes,
      });
    } catch (error) {
      throw new CliError(
        `Admin 上传失败 ${item.pack.packId}：网络错误 ${error.message}。${progressDetail}`,
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new CliError(
        `Admin 上传失败 ${item.pack.packId}：HTTP ${res.status} ${text.slice(0, 500)}。${progressDetail}`,
      );
    }
    console.log(
      `[http] PUT ${item.pack.packId} v${item.pack.packVersion} (${formatBytes(item.rawBytes.byteLength)} B) -> ${res.status}`,
    );
    submitted.push(item.pack.packId);
    await sleep(5);
  }

  // 上传完成后回读云端 manifest 校验顺序与逐本条目的版本 / 体积 / 哈希 / 客观题数。
  const cloudManifest = await fetchCloudManifest(apiUrl, adminToken);
  const selectedIds = items.map((item) => item.pack.packId);
  const actualSelectedOrder = cloudManifest.packs
    .filter((entry) => selectedIds.includes(entry.packId))
    .map((entry) => entry.packId);
  if (JSON.stringify(actualSelectedOrder) !== JSON.stringify(selectedIds)) {
    throw new CliError(
      `云端 manifest 顺序不符合预期：期望 ${selectedIds.join(' -> ')}，实得 ${actualSelectedOrder.join(' -> ')}`,
    );
  }
  const byPackId = new Map(cloudManifest.packs.map((entry) => [entry.packId, entry]));
  for (const item of items) {
    const entry = byPackId.get(item.pack.packId);
    if (
      entry === undefined
      || entry.packVersion !== item.pack.packVersion
      || entry.sizeBytes !== item.rawBytes.byteLength
      || entry.sha256 !== item.sha256
      || entry.objectiveQuestionCount !== item.entry.objectiveQuestionCount
    ) {
      throw new CliError(`云端 manifest 回读条目与上传内容不一致：${item.pack.packId}`);
    }
  }
  return cloudManifest;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`[publish-packs] ${error.message}\n${USAGE}\n`);
      process.exit(EXIT_USAGE);
    }
    throw error;
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const validators = await loadCoreValidators();
  const files = collectPackFiles(options.dir, options.packs);
  const validatedPacks = files.map((filePath) => validatePackFile(filePath, validators));
  assertUniquePackIds(validatedPacks);
  validatedPacks.sort((a, b) => a.pack.packId.localeCompare(b.pack.packId));

  const incremental = options.packs.length > 0;
  const baseMs = Date.now();
  const distDir = path.join(options.dir, '_dist');

  const totals = validatedPacks.reduce(
    (acc, item) => ({
      questions: acc.questions + item.pack.questions.length,
      objectiveQuestions: acc.objectiveQuestions + item.entryBase.objectiveQuestionCount,
      cards: acc.cards + item.pack.knowledgeCards.length,
      inspirations: acc.inspirations + item.pack.inspirations.length,
      bytes: acc.bytes + item.rawBytes.byteLength,
      evidence: acc.evidence + item.evidence.total,
    }),
    { questions: 0, objectiveQuestions: 0, cards: 0, inspirations: 0, bytes: 0, evidence: 0 },
  );

  const modeLabel = options.exportOnly
    ? 'export-only'
    : options.apiUrl !== null
      ? `admin-http (${options.apiUrl})`
      : `D1 ${options.mode}`;
  console.log(`[publish-packs] 模式：${modeLabel}`);
  console.log(`[publish-packs] 源目录：${options.dir}`);
  console.log(
    `[publish-packs] 前置校验通过：${validatedPacks.length} 本 | ${totals.questions} 题（${totals.objectiveQuestions} 客观） | `
      + `${totals.cards} 卡 | ${totals.inspirations} 灵感 | 引文 ${totals.evidence} 条 100% 命中 | `
      + `${formatBytes(totals.bytes)} B`,
  );

  // 1) 读取既有云端/镜像 manifest 并做防降级校验（发生在任何写入之前）。
  let existingManifest = null;
  let d1Mode = false;
  let httpMode = false;
  if (options.exportOnly) {
    existingManifest = readExistingDistManifest(distDir);
  } else if (options.apiUrl !== null) {
    httpMode = true;
    // 预读失败直接报错中止，绝不带着未知云端版本静默继续 PUT。
    existingManifest = await fetchCloudManifest(options.apiUrl, options.adminToken);
  } else {
    d1Mode = true;
    if (options.mode === 'remote') {
      assertD1PackTables(options.mode, options.persistTo);
    } else {
      ensureLocalTables(options.mode, options.persistTo);
    }
    existingManifest = readD1Manifest(options.mode, options.persistTo);
  }

  const items = buildItemsWithUpdatedAt(validatedPacks, baseMs, {
    existingManifest,
    incremental,
  });

  if (httpMode && incremental && existingManifest !== null) {
    const existingIds = new Set(existingManifest.packs.map((entry) => entry.packId));
    const updatedExisting = items
      .filter((item) => existingIds.has(item.pack.packId))
      .map((item) => item.pack.packId);
    if (updatedExisting.length > 0) {
      console.warn(
        `[publish-packs] 注意：Admin HTTP 模式服务端 PUT 会用 nowMs 重写已存在书包（${updatedExisting.join(', ')}）的 updatedAtMs，`
          + '--pack 增量更新可能破坏既有陈列顺序；生产增量更新优先推荐 D1 模式（--local/--remote）。',
      );
    }
  }

  const mergedManifest = mergeManifest(existingManifest, items, {
    force: options.force,
    baseMs,
    httpMode,
  });

  // 2) 仅导出静态镜像。
  if (options.exportOnly) {
    await writeDistMirror({
      distDir,
      manifest: mergedManifest,
      items,
      sourceDir: options.dir,
    });
    printManifestSummary(mergedManifest);
    return;
  }

  // 3) Admin HTTP 上传模式。
  if (httpMode) {
    const cloudManifest = await publishViaHttp({
      items,
      apiUrl: options.apiUrl,
      adminToken: options.adminToken,
    });
    const distManifest = {
      updatedAtMs: cloudManifest.updatedAtMs ?? baseMs,
      packs: cloudManifest.packs,
    };
    await writeDistMirror({
      distDir,
      manifest: distManifest,
      items,
      sourceDir: options.dir,
      apiUrl: options.apiUrl,
      adminToken: options.adminToken,
    });
    printManifestSummary(distManifest);
    return;
  }

  // 4) D1 直灌模式（--local / --remote）。
  if (!d1Mode) {
    throw new CliError('内部错误：未选择发布模式。');
  }
  // 写入 D1 前先校验合并后所有条目（含历史保留项）均具备完整 sizeBytes / sha256，防止写库后才在镜像导出阶段失败。
  assertMirrorManifestEntriesMetadata(mergedManifest, '合并后 manifest');
  const expected = publishToD1({
    items,
    mergedManifest,
    baseMs,
    mode: options.mode,
    persistTo: options.persistTo,
  });
  let verifiedManifest;
  try {
    verifiedManifest = verifyD1Write({
      items,
      expectedManifestBytes: expected.manifestBytes,
      expectedManifestHttpEtag: expected.manifestHttpEtag,
      baseMs,
      mode: options.mode,
      persistTo: options.persistTo,
    });
  } catch (error) {
    throw new CliError(`D1 批量导入已提交，但回读核验失败（云端可能已更新，请核查状态）：${error.message}`);
  }
  try {
    await writeDistMirror({
      distDir,
      manifest: verifiedManifest,
      items,
      sourceDir: options.dir,
      mode: options.mode,
      persistTo: options.persistTo,
    });
  } catch (error) {
    throw new CliError(
      `D1 已提交并回读核验通过，但本地 _dist 镜像导出失败（云端数据已生效，既有 _dist 未被破坏）：${error.message}`,
    );
  }
  printManifestSummary(verifiedManifest);
}

function isDirectExecution() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

const isDirectRun = isDirectExecution();

export {
  assertD1PackTables,
  assertImportResult,
  assertQueryResultRows,
  buildBatchSql,
  buildChunkStatements,
  buildItemsWithUpdatedAt,
  buildObjectSql,
  chunkBytes,
  compareManifestEntries,
  extractJson,
  extractRows,
  isSafePackId,
  mergeManifest,
  parseArgs,
  readD1ObjectByKey,
  runD1Import,
  runD1Query,
  sha256Hex,
  validateEvidence,
  validateManifestShape,
};

if (isDirectRun) {
  main().catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`[publish-packs] ${error.message}\n${USAGE}\n`);
      process.exit(EXIT_USAGE);
    }
    if (error instanceof CliError) {
      process.stderr.write(`[publish-packs] ${error.message}\n`);
      process.exit(EXIT_FAILED);
    }
    process.stderr.write(`[publish-packs] 未预期错误：${error?.stack ?? error}\n`);
    process.exit(EXIT_FAILED);
  });
}
