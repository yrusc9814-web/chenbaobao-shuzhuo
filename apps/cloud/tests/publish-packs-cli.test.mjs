/**
 * 云端书包一键批量发布 CLI 集成测试（VAN-404 / VAN-405 / VAN-417）。
 *
 * 覆盖：
 * 1. 参数与纯函数契约：256KB 分块、SQL 单语句 <100KB（防 SQLITE_TOOBIG & 无显式事务）、manifest 排序与防降级；
 * 2. `--export-only` 生成 `<dir>/_dist/{manifest.json,packs/*.glint.json}`（优先真实 `_cloud_packs` 9 本，否则 >256KB 夹具）；
 * 3. 真实本地 wrangler D1 全量发布 9 本云端书库（`book-22..30`）：
 *    - 校验 `d1_book_pack_objects` / `d1_book_pack_chunks`（book-27：262144 + 57629；
 *      book-29：262144 + 223191；book-30：262144 + 260526）与源文件字节 / SHA-256 100% 一致；
 *    - `D1BookPackStore.get()` 与 `createCloudApp()` 的 `GET /api/v1/packs/manifest` 顺序严格
 *      `book-22 → book-30`、`objectiveQuestionCount` 为 `20, 20, 28, 20, 48, 52, 36, 48, 48`；
 *    - `GET /api/v1/packs/book-27-lun-chi-jiu-zhan` 与 `book-30-jie-xian` 字节级无损流式下载；
 * 4. 版本防降级拦截（v2 已存在时默认拒绝 v1）、`--force` 覆盖、非同名历史云书包保留不丢失；
 * 5. `--api-url` + `--admin-token` HTTP 模式：逆序 PUT（book-30 → book-22）后在服务端自然形成
 *    `book-22 → book-30` 陈列顺序。
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path, { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { D1Stub } from './helpers/d1-stub.mjs';
import { CLOUD_DIR, REPO_ROOT, resolveWranglerBin } from './helpers/test-env.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const CLOUD_DIR_FROM_TEST = resolve(dirname(THIS_FILE), '..');
const CLI_SCRIPT = join(CLOUD_DIR_FROM_TEST, 'scripts', 'publish-packs.mjs');
const WRANGLER_BIN = resolveWranglerBin();
const DB_NAME = 'glint-club-db';
const CHUNK_SIZE = 256 * 1024;
const REAL_CLOUD_PACKS_DIR = resolve(REPO_ROOT, '..', 'books', '_cloud_packs');

const BOOK_22_ID = 'book-22-zhong-guo-she-hui-ge-jie-ji';
const BOOK_27_ID = 'book-27-lun-chi-jiu-zhan';
const BOOK_29_ID = 'book-29-xue-hui-shuo-bu';
const BOOK_30_ID = 'book-30-jie-xian';
const CLOUD_BOOK_IDS = [
  'book-22-zhong-guo-she-hui-ge-jie-ji',
  'book-23-fan-dui-ben-ben-zhu-yi',
  'book-24-shi-jian-lun',
  'book-25-tong-yi-zhan-xian-ce-lue',
  'book-26-mao-dun-lun',
  'book-27-lun-chi-jiu-zhan',
  'book-28-bie-rang-hou-zi-tiao-hui-bei-shang',
  'book-29-xue-hui-shuo-bu',
  'book-30-jie-xian',
];
const EXPECTED_OBJECTIVE_COUNTS = [20, 20, 28, 20, 48, 52, 36, 48, 48];
const EXPECTED_SIZES = [88604, 77557, 123879, 83391, 222873, 319773, 250902, 485335, 522670];
const HAS_REAL_CLOUD_PACKS = CLOUD_BOOK_IDS.every((packId) =>
  existsSync(join(REAL_CLOUD_PACKS_DIR, `${packId}.glint.json`)),
);

const {
  assertImportResult,
  assertQueryResultRows,
  buildBatchSql,
  buildItemsWithUpdatedAt,
  buildObjectSql,
  chunkBytes,
  extractJson,
  extractRows,
  isSafePackId,
  mergeManifest,
  parseArgs,
  readD1ObjectByKey,
  runD1Query,
  validateManifestShape,
} = await import(pathToFileURL(CLI_SCRIPT).href);

const tempDirs = [];

function makeTempDir(prefix = 'glint-publish-packs-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
});

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI_SCRIPT, ...args], {
    cwd: CLOUD_DIR,
    encoding: 'utf8',
    timeout: options.timeout ?? 240_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: 'false',
      NO_UPDATE_NOTIFIER: '1',
      CI: '1',
      ...(options.env ?? {}),
    },
  });
}

/** 异步运行 CLI（用于同进程内置 HTTP 服务测试，避免 spawnSync 阻塞事件循环）。 */
function runCliAsync(args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [CLI_SCRIPT, ...args], {
      cwd: CLOUD_DIR,
      windowsHide: true,
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: 'false',
        NO_UPDATE_NOTIFIER: '1',
        CI: '1',
        ...(options.env ?? {}),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({ status: code, stdout, stderr });
    });
  });
}

function runWrangler(args) {
  return spawnSync(process.execPath, [WRANGLER_BIN, ...args], {
    cwd: CLOUD_DIR,
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: 'false',
      NO_UPDATE_NOTIFIER: '1',
      CI: '1',
    },
  });
}

function findSqliteFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.sqlite')) out.push(full);
    }
  }
  return out;
}

async function openSqlite(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(dbPath);
}

async function findD1DbPath(persistDir) {
  for (const candidate of findSqliteFiles(persistDir)) {
    let rawDb = null;
    try {
      rawDb = await openSqlite(candidate);
      const tables = rawDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_book_pack_objects'")
        .all();
      if (tables.length === 1) return candidate;
    } catch {
      // unrelated sqlite file
    } finally {
      if (rawDb !== null) rawDb.close();
    }
  }
  return null;
}

function preparePersistDir() {
  const persistDir = makeTempDir('glint-publish-d1-');
  const apply = runWrangler(['d1', 'migrations', 'apply', DB_NAME, '--local', '--persist-to', persistDir]);
  expect(apply.status, `migrations apply failed: ${(apply.stderr || apply.stdout).slice(0, 800)}`).toBe(0);
  return persistDir;
}

function copyRealCloudPacksTo(destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const packId of CLOUD_BOOK_IDS) {
    copyFileSync(
      join(REAL_CLOUD_PACKS_DIR, `${packId}.glint.json`),
      join(destDir, `${packId}.glint.json`),
    );
  }
  return destDir;
}

/** 构造可通过 parseAndNormalizeBookPack 零 warnings 与证据 100% 命中的小书包夹具。 */
function buildValidPack(packId, packVersion = 1, options = {}) {
  const {
    title = `测试书 v${packVersion}`,
    paragraph = '这是用于校验证据引文的原文段落。',
    extraParagraph = null,
  } = options;
  const paragraphs = [paragraph];
  if (extraParagraph !== null) paragraphs.push(extraParagraph);
  return {
    schemaVersion: '1.0',
    packId,
    packVersion,
    book: {
      title,
      author: '测试作者',
      kind: 'methodology',
      subtitle: '测试副标题',
      summary: '测试简介',
      cover: { hue: 'cobalt', motif: 'overlapping_discs' },
    },
    chapters: [
      {
        id: 'ch-1',
        index: 0,
        title: '第一章',
        paragraphs,
      },
    ],
    knowledgeCards: [
      {
        id: 'card-1',
        title: '测试知识卡',
        frontTrigger: '触发面',
        backInsight: '洞见面',
        chapterIndex: 0,
        evidenceQuote: paragraph,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    questions: [
      {
        id: 'q-1',
        type: 'single_choice',
        prompt: '单选题干',
        options: ['选项甲', '选项乙'],
        correctOptionIndex: 0,
        referenceAnswer: '选项甲',
        explanation: '单选题解析',
        evidenceQuote: paragraph,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: 'q-2',
        type: 'true_false',
        prompt: '判断题干',
        correctAnswer: true,
        referenceAnswer: '正确',
        explanation: '判断题解析',
        evidenceQuote: paragraph,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    inspirations: [
      {
        id: 'ins-1',
        quote: paragraph,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    roleplayScenarios: [],
  };
}

function buildLargeValidPack(packId, packVersion = 1, minBytes = 300 * 1024) {
  const paragraph = '这是用于校验证据引文的原文段落。';
  const base = buildValidPack(packId, packVersion, { paragraph });
  const remaining = Math.max(0, minBytes - Buffer.byteLength(JSON.stringify(base), 'utf8'));
  const unit = '用于补足体积的段落内容。';
  const repeat = Math.ceil(remaining / Buffer.byteLength(unit, 'utf8')) + 1;
  return buildValidPack(packId, packVersion, {
    paragraph,
    extraParagraph: unit.repeat(repeat),
  });
}

async function readD1ManifestRaw(rawDb) {
  const chunks = rawDb
    .prepare("SELECT hex(data) AS data_hex FROM d1_book_pack_chunks WHERE object_key = 'manifest.json' ORDER BY chunk_index ASC")
    .all();
  const bytes = Buffer.concat(chunks.map((row) => Buffer.from(String(row.data_hex ?? ''), 'hex')));
  return JSON.parse(bytes.toString('utf8'));
}

describe('publish-packs CLI: 参数解析与纯函数契约', () => {
  it('参数校验：未知参数 / 缺 admin token / 非法 packId 一律拒绝', () => {
    const savedToken = process.env.GLINT_ADMIN_TOKEN;
    delete process.env.GLINT_ADMIN_TOKEN;
    try {
      expect(() => parseArgs(['--wat'])).toThrow(/未知参数/);
      expect(() => parseArgs(['--api-url', 'https://example.com'])).toThrow(/--admin-token/);
      expect(() => parseArgs(['--pack', '../evil'])).toThrow(/非法 --pack/);
      expect(() => parseArgs(['--pack', 'a/b'])).toThrow(/非法 --pack/);
      expect(() => parseArgs(['--api-url', 'ftp://example.com', '--admin-token', 't'])).toThrow(/http\/https/);
      const parsed = parseArgs(['--api-url', 'https://example.com/', '--admin-token', 'token-1', '--pack', `${BOOK_22_ID},${BOOK_27_ID}`]);
      expect(parsed.apiUrl).toBe('https://example.com');
      expect(parsed.adminToken).toBe('token-1');
      expect(parsed.packs).toEqual([BOOK_22_ID, BOOK_27_ID]);
    } finally {
      if (savedToken !== undefined) process.env.GLINT_ADMIN_TOKEN = savedToken;
    }
  });

  it('chunkBytes 按 256KB 切块；buildObjectSql 每条语句 <100KB 且无显式事务', () => {
    const bytes = Buffer.alloc(319773, 0x61);
    const chunks = chunkBytes(bytes);
    expect(chunks.map((chunk) => chunk.byteLength)).toEqual([262144, 57629]);
    expect(chunkBytes(Buffer.alloc(485335, 0x61)).map((chunk) => chunk.byteLength)).toEqual([262144, 223191]);
    expect(chunkBytes(Buffer.alloc(522670, 0x61)).map((chunk) => chunk.byteLength)).toEqual([262144, 260526]);

    const sql = buildObjectSql({
      objectKey: `packs/${BOOK_27_ID}.glint.json`,
      rawBytes: bytes,
      httpEtag: `"${'a'.repeat(32)}"`,
      customMetadataJson: JSON.stringify({
        packId: BOOK_27_ID,
        packVersion: '1',
        sha256: sha256Hex(bytes),
      }),
      updatedAtMs: 1_700_000_000_000,
    });

    expect(sql).not.toMatch(/\bBEGIN\s+TRANSACTION\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql).toContain("DELETE FROM d1_book_pack_chunks WHERE object_key = 'packs/book-27-lun-chi-jiu-zhan.glint.json';");
    expect(sql).toContain("INSERT OR REPLACE INTO d1_book_pack_objects");
    expect(sql).toContain("X'");
    expect(sql).toContain('CAST(data || X');

    const statements = sql
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('--'));
    expect(statements.length).toBeGreaterThan(5);
    for (const statement of statements) {
      expect(statement.length, statement.slice(0, 80)).toBeLessThan(100_000);
    }
    // 单书 SQL 文本约 650KB，远低于 D1 单文件执行上限。
    expect(sql.length).toBeGreaterThan(640_000);
  });

  it('extractJson / extractRows 兼容 wrangler 日志噪音', () => {
    const noisy = '[wrangler] some log\n[{"results":[{"id":"b"}],"success":true}]\nmore log';
    expect(extractJson(noisy)).toEqual([{ results: [{ id: 'b' }], success: true }]);
    expect(extractJson('not json')).toBeNull();
    expect(extractRows([{ results: [{ id: 'a' }] }])).toEqual([{ id: 'a' }]);
    expect(extractRows({ results: [{ id: 'b' }] })).toEqual([{ id: 'b' }]);
    expect(extractRows([])).toEqual([]);
  });

  it('mergeManifest：book-22→30 顺序、防版本降级与非同名历史书包保留', () => {
    const baseMs = 1_700_000_000_000;
    const items = CLOUD_BOOK_IDS.map((packId, index) => ({
      pack: { packId, packVersion: 1 },
      entry: { packId, packVersion: 1, updatedAtMs: baseMs - index * 1000 },
    }));
    const existing = {
      updatedAtMs: baseMs - 10_000,
      packs: [{ packId: 'legacy-cloud-pack', packVersion: 1, updatedAtMs: baseMs - 20_000 }],
    };
    const merged = mergeManifest(existing, items, { force: false, baseMs });
    expect(merged.packs.map((entry) => entry.packId)).toEqual([...CLOUD_BOOK_IDS, 'legacy-cloud-pack']);
    expect(merged.updatedAtMs).toBe(baseMs);

    const higherExisting = {
      updatedAtMs: baseMs,
      packs: [{ packId: BOOK_22_ID, packVersion: 2, updatedAtMs: baseMs }],
    };
    expect(() => mergeManifest(higherExisting, [items[0]], { force: false, baseMs })).toThrow(/版本降级拦截/);
    const forced = mergeManifest(higherExisting, [items[0]], { force: true, baseMs });
    expect(forced.packs.find((entry) => entry.packId === BOOK_22_ID)?.packVersion).toBe(1);

    // M-03：同版本同 sha256 幂等放行；同版本异 sha256 默认拦截，--force 可显式覆盖，HTTP 模式一律拒绝。
    const sameVerExisting = {
      updatedAtMs: baseMs,
      packs: [{ packId: BOOK_22_ID, packVersion: 1, sha256: 'aa'.repeat(32), updatedAtMs: baseMs }],
    };
    const sameContentItem = {
      pack: { packId: BOOK_22_ID, packVersion: 1 },
      entry: { packId: BOOK_22_ID, packVersion: 1, sha256: 'aa'.repeat(32), updatedAtMs: baseMs },
    };
    const diffContentItem = {
      pack: { packId: BOOK_22_ID, packVersion: 1 },
      entry: { packId: BOOK_22_ID, packVersion: 1, sha256: 'bb'.repeat(32), updatedAtMs: baseMs },
    };
    expect(() => mergeManifest(sameVerExisting, [sameContentItem], { force: false, baseMs })).not.toThrow();
    expect(() => mergeManifest(sameVerExisting, [diffContentItem], { force: false, baseMs })).toThrow(/同版本异内容拦截/);
    expect(() => mergeManifest(sameVerExisting, [diffContentItem], { force: true, baseMs, httpMode: true })).toThrow(/禁止同版本覆盖异内容/);
    const forcedSameVer = mergeManifest(sameVerExisting, [diffContentItem], { force: true, baseMs });
    expect(forcedSameVer.packs.find((entry) => entry.packId === BOOK_22_ID)?.sha256).toBe('bb'.repeat(32));
  });

  it('CLI 参数互斥、缺值守卫、明文 http 回环护栏与 packId 安全契约', () => {
    const savedToken = process.env.GLINT_ADMIN_TOKEN;
    delete process.env.GLINT_ADMIN_TOKEN;
    try {
      expect(() => parseArgs(['--local', '--remote'])).toThrow(/不能同时使用/);
      expect(() => parseArgs(['--export-only', '--remote'])).toThrow(/export-only/);
      expect(() => parseArgs(['--export-only', '--persist-to', 'x'])).toThrow(/export-only/);
      expect(() => parseArgs(['--export-only', '--api-url', 'https://example.com', '--admin-token', 't'])).toThrow(/export-only/);
      expect(() => parseArgs(['--api-url', 'https://example.com', '--admin-token', 't', '--local'])).toThrow(/--api-url/);
      expect(() => parseArgs(['--api-url', 'https://example.com', '--admin-token', 't', '--persist-to', 'x'])).toThrow(/--api-url/);
      expect(() => parseArgs(['--remote', '--persist-to', 'x'])).toThrow(/--persist-to/);
      expect(() => parseArgs(['--dir', '--pack'])).toThrow(/需要一个参数/);
      expect(() => parseArgs(['--pack', '-x'])).toThrow(/需要一个参数/);
      expect(() => parseArgs(['--api-url', '--admin-token', 't'])).toThrow(/需要一个参数/);
      expect(() => parseArgs(['--persist-to', '-foo'])).toThrow(/需要一个参数/);
      expect(() => parseArgs(['--api-url', 'http://example.com', '--admin-token', 't'])).toThrow(/回环/);
      expect(parseArgs(['--api-url', 'http://127.0.0.1:8787', '--admin-token', 't']).apiUrl)
        .toBe('http://127.0.0.1:8787');
      expect(parseArgs(['--api-url', 'http://localhost:8787', '--admin-token', 't']).apiUrl)
        .toBe('http://localhost:8787');
      expect(parseArgs(['--api-url', 'http://[::1]:8787', '--admin-token', 't']).apiUrl)
        .toBe('http://[::1]:8787');
      expect(parseArgs(['--api-url', 'https://example.com', '--admin-token', 't']).apiUrl)
        .toBe('https://example.com');
      expect(() => parseArgs(['--pack', '.'])).toThrow(/非法 --pack/);
      expect(() => parseArgs(['--pack', '书'])).toThrow(/非法 --pack/);
      expect(() => parseArgs(['--pack', 'a'.repeat(81)])).toThrow(/非法 --pack/);
      expect(isSafePackId('.')).toBe(false);
      expect(isSafePackId('..')).toBe(false);
      expect(isSafePackId('a..b')).toBe(false);
      expect(isSafePackId('book-22_ok.v1')).toBe(true);
    } finally {
      if (savedToken !== undefined) process.env.GLINT_ADMIN_TOKEN = savedToken;
    }
  });

  it('Wrangler 返回体解析：拒绝 D1 Import 统计结构作为查询结果，按 mode 严检 Wrangler 4.172.1 嵌套远端导入与本地结果', () => {
    const queryRows = assertQueryResultRows([
      { results: [{ name: 'd1_book_pack_objects' }], success: true, meta: { duration: 0 } },
    ]);
    expect(queryRows).toEqual([{ name: 'd1_book_pack_objects' }]);

    // Wrangler 4.172.1 `--remote --file --json` 真实返回形态（Database size (MB) 为 .toFixed(2) 字符串）。
    const realRemoteImport = [
      {
        results: [
          {
            'Total queries executed': 12,
            'Rows read': 0,
            'Rows written': 3,
            'Database size (MB)': '0.25',
          },
        ],
        success: true,
        finalBookmark: '00000001-00000001-00000001-00000000000000000000000000000000',
        meta: { duration: 12.3, rows_read: 0, rows_written: 3, size_after: 250_000 },
      },
    ];
    const flatImportStats = [
      { 'Total queries executed': 12, 'Rows read': 0, 'Rows written': 3, 'Database size (MB)': 0.25 },
    ];
    expect(() => assertQueryResultRows(realRemoteImport)).toThrow(/Import 统计/);
    expect(() => assertQueryResultRows(flatImportStats)).toThrow(/Import 统计/);
    expect(() => assertQueryResultRows({ 'Total queries executed': 1 })).toThrow(/Import 统计/);
    expect(() => assertQueryResultRows([{ results: [{ 'Rows written': 1 }], success: true }]))
      .toThrow(/Import 统计/);

    expect(assertImportResult(realRemoteImport, 'remote')).toMatchObject({ kind: 'stats' });
    expect(assertImportResult(realRemoteImport)).toMatchObject({ kind: 'stats' });
    expect(assertImportResult(flatImportStats)).toMatchObject({ kind: 'stats' });
    expect(assertImportResult([{ results: [], success: true, meta: {} }], 'local'))
      .toMatchObject({ kind: 'results' });

    // 远端模式严检：缺 results / 缺统计字段 / 非法 Database size (MB) 字符串必须拒绝。
    expect(() => assertImportResult([{ success: true }], 'remote')).toThrow(/统计行/);
    expect(() => assertImportResult([{ results: [], success: true }], 'remote')).toThrow(/统计行/);
    expect(() => assertImportResult([
      { results: [{ 'Total queries executed': 1, 'Rows read': 0 }], success: true },
    ], 'remote')).toThrow(/Rows written/);
    expect(() => assertImportResult([
      {
        results: [
          {
            'Total queries executed': 1,
            'Rows read': 0,
            'Rows written': 1,
            'Database size (MB)': 'not-a-number',
          },
        ],
        success: true,
      },
    ], 'remote')).toThrow(/Database size/);

    // 本地与默认模式必须要求 results 数组且 success === true。
    expect(() => assertImportResult([{ success: true }], 'local')).toThrow(/results/);
    expect(() => assertImportResult([{ success: true }])).toThrow(/results/);
    expect(() => assertImportResult([{ results: [], success: false }])).toThrow(/导入失败/);
    expect(() => assertQueryResultRows([{ results: [], success: false }])).toThrow(/查询失败/);
    expect(() => assertQueryResultRows([])).toThrow();
    expect(() => assertImportResult([])).toThrow();
  });

  it('validateManifestShape 拒绝脏 packVersion 与重复 packId；HTTP --force 遇高版本拒绝', () => {
    expect(() => validateManifestShape({ packs: [{ packId: 'a', packVersion: '3' }] }, '测试 manifest'))
      .toThrow(/packVersion 非法/);
    expect(() => validateManifestShape({ packs: [{ packId: 'a', packVersion: 0 }] })).toThrow(/packVersion 非法/);
    expect(() => validateManifestShape({ packs: [{ packId: 'a', packVersion: 1.5 }] })).toThrow(/packVersion 非法/);
    expect(() => validateManifestShape({ packs: [{ packId: '.', packVersion: 1 }] })).toThrow(/packId 非法/);
    expect(() => validateManifestShape({
      packs: [{ packId: 'a', packVersion: 1 }, { packId: 'a', packVersion: 2 }],
    })).toThrow(/重复 packId/);
    expect(() => validateManifestShape({ packs: 'no' })).toThrow(/packs 数组/);
    expect(validateManifestShape({ packs: [{ packId: 'a', packVersion: 1 }] }).packs).toHaveLength(1);

    const baseMs = 1_700_000_000_000;
    const higherExisting = {
      updatedAtMs: baseMs,
      packs: [{ packId: BOOK_22_ID, packVersion: 2, updatedAtMs: baseMs }],
    };
    const lowerItem = [{ pack: { packId: BOOK_22_ID, packVersion: 1 }, entry: { packId: BOOK_22_ID, packVersion: 1, updatedAtMs: baseMs } }];
    expect(() => mergeManifest(higherExisting, lowerItem, { force: true, baseMs, httpMode: true }))
      .toThrow(/Admin HTTP 接口不支持强制降级/);
  });

  it('buildItemsWithUpdatedAt：--pack 增量更新已存在书包保留原 updatedAtMs 槽位', () => {
    const baseMs = 1_700_000_000_000;
    const existing = {
      updatedAtMs: baseMs - 10_000,
      packs: [
        { packId: 'book-22-a', packVersion: 1, updatedAtMs: baseMs - 10_000 },
        { packId: 'book-23-b', packVersion: 1, updatedAtMs: baseMs - 11_000 },
      ],
    };
    const validated = [{
      pack: { packId: 'book-23-b', packVersion: 2 },
      entryBase: { packId: 'book-23-b', packVersion: 2, objectiveQuestionCount: 0 },
    }];
    const incrementalItems = buildItemsWithUpdatedAt(validated, baseMs, {
      existingManifest: existing,
      incremental: true,
    });
    expect(incrementalItems[0].entry.updatedAtMs).toBe(baseMs - 11_000);
    const fullItems = buildItemsWithUpdatedAt(validated, baseMs, {
      existingManifest: existing,
      incremental: false,
    });
    expect(fullItems[0].entry.updatedAtMs).toBe(baseMs);
  });

  it('buildBatchSql：多书包 + manifest 合并为单 SQL，无显式事务且每条语句 <100KB', () => {
    const baseMs = 1_700_000_000_000;
    const bytes = Buffer.alloc(120_000, 0x61);
    const rawItems = ['book-22-a', 'book-23-b'].map((packId, index) => {
      const httpEtag = `"${sha256Hex(bytes).slice(0, 32)}"`;
      return {
        pack: { packId, packVersion: 1 },
        rawBytes: bytes,
        httpEtag,
        sha256: sha256Hex(bytes),
        entry: { packId, packVersion: 1, updatedAtMs: baseMs - index * 1000 },
      };
    });
    const mergedManifest = {
      updatedAtMs: baseMs,
      packs: rawItems.map((item) => ({
        packId: item.pack.packId,
        packVersion: 1,
        updatedAtMs: item.entry.updatedAtMs,
      })),
    };
    const sql = buildBatchSql({ items: rawItems, mergedManifest, baseMs });
    expect(sql).not.toMatch(/\bBEGIN\s+TRANSACTION\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql.match(/DELETE FROM d1_book_pack_chunks/g)).toHaveLength(3);
    expect(sql).toContain("VALUES ('packs/book-22-a.glint.json'");
    expect(sql).toContain("VALUES ('manifest.json'");
    const statements = sql
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('--'));
    for (const statement of statements) {
      expect(statement.length, statement.slice(0, 80)).toBeLessThan(100_000);
    }
  });

  it('非法参数子进程退出码为 2', () => {
    const res = runCli(['--wat']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('未知参数');
  });
});

describe('publish-packs CLI: --export-only 静态镜像', () => {
  it('生成合法的 _dist/manifest.json 与 _dist/packs/*.glint.json（真实 9 本或 >256KB 夹具）', () => {
    const dir = makeTempDir('glint-export-only-');
    let expectedIds;
    if (HAS_REAL_CLOUD_PACKS) {
      copyRealCloudPacksTo(dir);
      expectedIds = CLOUD_BOOK_IDS;
    } else {
      const bigPack = buildValidPack(BOOK_27_ID, 1, {
        title: '多分块导出夹具',
        extraParagraph: '用于补足体积的段落内容。'.repeat(40_000),
      });
      writeFileSync(join(dir, `${BOOK_27_ID}.glint.json`), JSON.stringify(bigPack));
      expectedIds = [BOOK_27_ID];
    }

    const res = runCli(['--export-only', '--dir', dir]);
    expect(res.status, res.stderr || res.stdout).toBe(0);
    const manifestPath = join(dir, '_dist', 'manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    expect(manifest.packs.map((entry) => entry.packId)).toEqual(expectedIds);
    expect(typeof manifest.updatedAtMs).toBe('number');

    if (HAS_REAL_CLOUD_PACKS) {
      expect(manifest.packs.map((entry) => entry.objectiveQuestionCount)).toEqual(EXPECTED_OBJECTIVE_COUNTS);
      expect(manifest.packs.map((entry) => entry.sizeBytes)).toEqual(EXPECTED_SIZES);
      for (let i = 1; i < manifest.packs.length; i += 1) {
        expect(manifest.packs[i - 1].updatedAtMs - manifest.packs[i].updatedAtMs).toBe(1000);
      }
    } else {
      const fixtureBytes = readFileSync(join(dir, `${BOOK_27_ID}.glint.json`));
      expect(fixtureBytes.byteLength).toBeGreaterThan(CHUNK_SIZE);
      expect(manifest.packs[0].sizeBytes).toBe(fixtureBytes.byteLength);
    }

    for (const packId of expectedIds) {
      const srcBytes = readFileSync(join(dir, `${packId}.glint.json`));
      const distBytes = readFileSync(join(dir, '_dist', 'packs', `${packId}.glint.json`));
      expect(distBytes.equals(srcBytes), `${packId} 字节应一致`).toBe(true);
    }

    // 重跑幂等（读已有 _dist 再合并后顺序仍一致）。
    const rerun = runCli(['--export-only', '--dir', dir]);
    expect(rerun.status, rerun.stderr || rerun.stdout).toBe(0);
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).packs.map((e) => e.packId)).toEqual(expectedIds);
  });
});

describe('publish-packs CLI: 前置拦截契约（非法 packId / BOM / 引文 / contentHash / 脏 manifest）', () => {
  function writeSinglePackDir(packId, packJson, fileName = `${packId}.glint.json`) {
    const dir = makeTempDir('glint-precheck-');
    writeFileSync(join(dir, fileName), JSON.stringify(packJson));
    return dir;
  }

  it('非法 packId（中文 / 超长 / 单点）与 UTF-8 BOM 直接拒绝', () => {
    const chineseDir = writeSinglePackDir('中文书包', buildValidPack('中文书包', 1));
    const chinese = runCli(['--export-only', '--dir', chineseDir]);
    expect(chinese.status).not.toBe(0);
    expect(`${chinese.stderr}${chinese.stdout}`).toContain('packId 非法');

    const longId = 'a'.repeat(81);
    const longDir = writeSinglePackDir(longId, buildValidPack(longId, 1));
    const longRes = runCli(['--export-only', '--dir', longDir]);
    expect(longRes.status).not.toBe(0);
    expect(`${longRes.stderr}${longRes.stdout}`).toContain('packId 非法');

    const dotDir = writeSinglePackDir('.', buildValidPack('.', 1));
    const dotRes = runCli(['--export-only', '--dir', dotDir]);
    expect(dotRes.status).not.toBe(0);
    expect(`${dotRes.stderr}${dotRes.stdout}`).toContain('packId 非法');

    const bomDir = makeTempDir('glint-bom-');
    const bomPack = buildValidPack('bom-pack', 1);
    writeFileSync(
      join(bomDir, 'bom-pack.glint.json'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(bomPack), 'utf8')]),
    );
    const bomRes = runCli(['--export-only', '--dir', bomDir]);
    expect(bomRes.status).not.toBe(0);
    expect(`${bomRes.stderr}${bomRes.stdout}`).toContain('BOM');
  });

  it('引文未命中与 contentHash 告警拒绝发布', () => {
    const quotePack = buildValidPack('bad-evidence', 1);
    quotePack.questions[0].evidenceQuote = '完全不存在的引文XYZ';
    const quoteDir = writeSinglePackDir('bad-evidence', quotePack);
    const quoteRes = runCli(['--export-only', '--dir', quoteDir]);
    expect(quoteRes.status).not.toBe(0);
    expect(`${quoteRes.stderr}${quoteRes.stdout}`).toContain('证据引文校验失败');

    const hashPack = buildValidPack('bad-content-hash', 1);
    hashPack.chapters[0].contentHash = 'bogus-external-hash';
    const hashDir = writeSinglePackDir('bad-content-hash', hashPack);
    const hashRes = runCli(['--export-only', '--dir', hashDir]);
    expect(hashRes.status).not.toBe(0);
    expect(`${hashRes.stderr}${hashRes.stdout}`).toContain('contentHash 告警');
  });

  it('历史 _dist manifest 脏 packVersion 字符串不静默绕过防降级', () => {
    const dir = writeSinglePackDir('book-22-dirty', buildValidPack('book-22-dirty', 1));
    mkdirSync(join(dir, '_dist'), { recursive: true });
    writeFileSync(
      join(dir, '_dist', 'manifest.json'),
      JSON.stringify({
        updatedAtMs: 1_700_000_000_000,
        packs: [{ packId: 'book-22-dirty', packVersion: '3' }],
      }),
    );
    const res = runCli(['--export-only', '--dir', dir]);
    expect(res.status).not.toBe(0);
    expect(`${res.stderr}${res.stdout}`).toContain('packVersion 非法');
  });
});

describe('publish-packs CLI: 真实本地 D1 全量发布与 Worker 联调', () => {
  it.skipIf(!HAS_REAL_CLOUD_PACKS)(
    '9 本云端书库分块/元数据/SHA-256/顺序、book-27/29/30 跨 2 块无损下载全部一致',
    async () => {
      const persistDir = preparePersistDir();
      const packsDir = makeTempDir('glint-cloud-packs-d1-');
      copyRealCloudPacksTo(packsDir);

      const cli = runCli(['--local', '--dir', packsDir, '--persist-to', persistDir]);
      expect(cli.status, cli.stderr || cli.stdout).toBe(0);
      expect(cli.stdout).toContain('[verify] D1 回读核验');
      expect(cli.stdout).toContain('book-27-lun-chi-jiu-zhan v1 | 2 chunks (262144 + 57629)');
      expect(cli.stdout).toContain('book-29-xue-hui-shuo-bu v1 | 2 chunks (262144 + 223191)');
      expect(cli.stdout).toContain('book-30-jie-xian v1 | 2 chunks (262144 + 260526)');
      expect(cli.stdout).toContain('book-22-zhong-guo-she-hui-ge-jie-ji v1');

      const dbPath = await findD1DbPath(persistDir);
      expect(dbPath, '找不到包含 d1_book_pack_objects 的 D1 SQLite 文件').not.toBeNull();

      // 1) 直接检查 D1 表：size_bytes / http_etag / custom_metadata_json / 分块拼装 SHA-256。
      const rawDb = await openSqlite(dbPath);
      try {
        for (const packId of CLOUD_BOOK_IDS) {
          const srcBytes = readFileSync(join(packsDir, `${packId}.glint.json`));
          const srcSha = sha256Hex(srcBytes);
          const objectKey = `packs/${packId}.glint.json`;
          const meta = rawDb
            .prepare(
              'SELECT object_key, size_bytes, http_etag, custom_metadata_json, updated_at_ms FROM d1_book_pack_objects WHERE object_key = ?',
            )
            .get(objectKey);
          expect(meta, packId).toBeTruthy();
          expect(Number(meta.size_bytes)).toBe(srcBytes.byteLength);
          expect(meta.http_etag).toBe(`"${srcSha.slice(0, 32)}"`);
          expect(JSON.parse(meta.custom_metadata_json)).toEqual({
            packId,
            packVersion: '1',
            sha256: srcSha,
          });

          const chunks = rawDb
            .prepare(
              'SELECT chunk_index, length(data) AS chunk_bytes, data FROM d1_book_pack_chunks WHERE object_key = ? ORDER BY chunk_index ASC',
            )
            .all(objectKey);
          const expectedChunkCount = Math.max(1, Math.ceil(srcBytes.byteLength / CHUNK_SIZE));
          expect(chunks.length, packId).toBe(expectedChunkCount);
          expect(chunks.map((row) => Number(row.chunk_index))).toEqual(
            Array.from({ length: expectedChunkCount }, (_, i) => i),
          );
          for (const chunk of chunks) {
            expect(Number(chunk.chunk_bytes)).toBeLessThanOrEqual(CHUNK_SIZE);
          }
          const rebuilt = Buffer.concat(chunks.map((row) => Buffer.from(row.data)));
          expect(rebuilt.byteLength).toBe(srcBytes.byteLength);
          expect(sha256Hex(rebuilt)).toBe(srcSha);
          expect(rebuilt.equals(srcBytes), `${packId} 字节级还原`).toBe(true);
        }

        // 特别断言各双分块大包的 256KB 分块切分边界：
        // book-27：262144 + 57629；book-29：262144 + 223191；book-30：262144 + 260526。
        const readChunks = (packId) => rawDb
          .prepare(
            'SELECT chunk_index, length(data) AS chunk_bytes FROM d1_book_pack_chunks WHERE object_key = ? ORDER BY chunk_index ASC',
          )
          .all(`packs/${packId}.glint.json`);
        expect(readChunks(BOOK_27_ID)).toEqual([
          { chunk_index: 0, chunk_bytes: 262144 },
          { chunk_index: 1, chunk_bytes: 57629 },
        ]);
        expect(readChunks(BOOK_29_ID)).toEqual([
          { chunk_index: 0, chunk_bytes: 262144 },
          { chunk_index: 1, chunk_bytes: 223191 },
        ]);
        expect(readChunks(BOOK_30_ID)).toEqual([
          { chunk_index: 0, chunk_bytes: 262144 },
          { chunk_index: 1, chunk_bytes: 260526 },
        ]);
      } finally {
        rawDb.close();
      }

      // 2) D1BookPackStore + createCloudApp 联调：manifest 顺序与下载字节一致。
      const { createCloudApp } = await import('../src/index.ts');
      const { D1BookPackStore } = await import('../src/d1-pack-store.ts');
      const db = new D1Stub(dbPath);
      try {
        const store = new D1BookPackStore(db);
        for (const [packId, expectedSize] of [
          [BOOK_27_ID, 319773],
          [BOOK_29_ID, 485335],
          [BOOK_30_ID, 522670],
        ]) {
          const storedObject = await store.get(`packs/${packId}.glint.json`);
          expect(storedObject, packId).not.toBeNull();
          expect(storedObject.size, packId).toBe(expectedSize);
          expect(storedObject.customMetadata).toMatchObject({
            packId,
            packVersion: '1',
          });
          const storedBuffered = Buffer.from(await storedObject.arrayBuffer());
          const srcBytes = readFileSync(join(packsDir, `${packId}.glint.json`));
          expect(storedBuffered.byteLength, packId).toBe(expectedSize);
          expect(sha256Hex(storedBuffered), packId).toBe(sha256Hex(srcBytes));
          expect(storedBuffered.equals(srcBytes), `${packId} D1 流式回读字节一致`).toBe(true);
        }

        const app = createCloudApp({ now: () => Date.UTC(2026, 0, 16, 4, 0, 0) });
        const env = {
          DB: db,
          BOOK_PACKS_BACKEND: 'd1',
          BOOTSTRAP_ADMIN_SECRET: 'publish-packs-d1-test-secret',
        };

        const bootRes = await app.request(
          'https://cloud.test/api/v1/auth/bootstrap',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              bootstrapSecret: 'publish-packs-d1-test-secret',
              clubName: '发布测试书院',
              adminDisplayName: '院长',
            }),
          },
          env,
        );
        expect(bootRes.status).toBe(200);
        const bootJson = await bootRes.json();
        expect(bootJson.token).toBeTruthy();
        const token = bootJson.token;

        const manifestRes = await app.request(
          'https://cloud.test/api/v1/packs/manifest',
          { headers: { Authorization: `Bearer ${token}` } },
          env,
        );
        expect(manifestRes.status).toBe(200);
        const manifestJson = await manifestRes.json();
        expect(manifestJson.packs.map((entry) => entry.packId)).toEqual(CLOUD_BOOK_IDS);
        expect(manifestJson.packs.map((entry) => entry.objectiveQuestionCount)).toEqual(
          EXPECTED_OBJECTIVE_COUNTS,
        );
        expect(manifestJson.packs.map((entry) => entry.sizeBytes)).toEqual(EXPECTED_SIZES);

        const downloadRes = await app.request(
          `https://cloud.test/api/v1/packs/${BOOK_27_ID}`,
          { headers: { Authorization: `Bearer ${token}` } },
          env,
        );
        expect(downloadRes.status).toBe(200);
        expect(downloadRes.headers.get('x-glint-pack-id')).toBe(BOOK_27_ID);
        expect(downloadRes.headers.get('x-glint-pack-version')).toBe('1');
        expect(downloadRes.headers.get('etag')).toBeTruthy();
        const downloaded = Buffer.from(await downloadRes.arrayBuffer());
        expect(downloaded.byteLength).toBe(319773);
        expect(downloaded.equals(readFileSync(join(packsDir, `${BOOK_27_ID}.glint.json`)))).toBe(true);

        // 最大书包 book-30（522,670 B，双分块）经 Worker 流式下载仍字节无损。
        const downloadRes30 = await app.request(
          `https://cloud.test/api/v1/packs/${BOOK_30_ID}`,
          { headers: { Authorization: `Bearer ${token}` } },
          env,
        );
        expect(downloadRes30.status).toBe(200);
        expect(downloadRes30.headers.get('x-glint-pack-id')).toBe(BOOK_30_ID);
        expect(downloadRes30.headers.get('x-glint-pack-version')).toBe('1');
        const downloaded30 = Buffer.from(await downloadRes30.arrayBuffer());
        const src30Bytes = readFileSync(join(packsDir, `${BOOK_30_ID}.glint.json`));
        expect(downloaded30.byteLength).toBe(522670);
        expect(sha256Hex(downloaded30)).toBe(sha256Hex(src30Bytes));
        expect(downloaded30.equals(src30Bytes)).toBe(true);
      } finally {
        db.close();
      }
    },
    240_000,
  );
});

describe('publish-packs CLI: 无外部书库必跑的多分块 D1 + Worker 联调', () => {
  it(
    '动态生成 >300KB 书包跨 2 个 256KB 分块：真实 CLI --local 写入、--command 回读、D1BookPackStore 与 Worker 下载字节级无损',
    async () => {
      const persistDir = preparePersistDir();
      const dir = makeTempDir('glint-multichunk-');
      const packId = 'book-99-multichunk-fixture';
      const rawPack = buildLargeValidPack(packId, 1, 300 * 1024);
      const filePath = join(dir, `${packId}.glint.json`);
      writeFileSync(filePath, JSON.stringify(rawPack));
      const rawBytes = readFileSync(filePath);
      expect(rawBytes.byteLength).toBeGreaterThan(300 * 1024);
      expect(rawBytes.byteLength).toBeGreaterThan(CHUNK_SIZE);

      // 验证 runD1Query 走 --command 能读取真实本地 SQLite 表结构。
      const tableRows = runD1Query({
        sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('d1_book_pack_objects', 'd1_book_pack_chunks');",
        mode: 'local',
        persistTo: persistDir,
      });
      expect(tableRows.map((row) => row.name).sort()).toEqual([
        'd1_book_pack_chunks',
        'd1_book_pack_objects',
      ]);

      const cli = runCli(['--local', '--dir', dir, '--persist-to', persistDir]);
      expect(cli.status, cli.stderr || cli.stdout).toBe(0);
      expect(cli.stdout).toContain(`${packId} v1 | 2 chunk(s)`);
      expect(cli.stdout).toContain('[verify] D1 回读核验');

      const dbPath = await findD1DbPath(persistDir);
      expect(dbPath).not.toBeNull();

      const srcSha = sha256Hex(rawBytes);
      const rawDb = await openSqlite(dbPath);
      try {
        const meta = rawDb
          .prepare(
            'SELECT size_bytes, http_etag, custom_metadata_json, updated_at_ms FROM d1_book_pack_objects WHERE object_key = ?',
          )
          .get(`packs/${packId}.glint.json`);
        expect(meta).toBeTruthy();
        expect(Number(meta.size_bytes)).toBe(rawBytes.byteLength);
        expect(meta.http_etag).toBe(`"${srcSha.slice(0, 32)}"`);
        expect(JSON.parse(meta.custom_metadata_json)).toEqual({
          packId,
          packVersion: '1',
          sha256: srcSha,
        });

        const chunks = rawDb
          .prepare(
            'SELECT chunk_index, length(data) AS chunk_bytes, data FROM d1_book_pack_chunks WHERE object_key = ? ORDER BY chunk_index ASC',
          )
          .all(`packs/${packId}.glint.json`);
        expect(chunks.length).toBe(2);
        expect(chunks.map((row) => Number(row.chunk_index))).toEqual([0, 1]);
        expect(chunks.map((row) => Number(row.chunk_bytes))).toEqual([
          CHUNK_SIZE,
          rawBytes.byteLength - CHUNK_SIZE,
        ]);
        const rebuilt = Buffer.concat(chunks.map((row) => Buffer.from(row.data)));
        expect(rebuilt.equals(rawBytes)).toBe(true);
        expect(sha256Hex(rebuilt)).toBe(srcSha);
      } finally {
        rawDb.close();
      }

      // 通过 readD1ObjectByKey 逐块 --command 回读，字节与 SHA-256 无损。
      const d1Object = readD1ObjectByKey({
        objectKey: `packs/${packId}.glint.json`,
        mode: 'local',
        persistTo: persistDir,
      });
      expect(d1Object).not.toBeNull();
      expect(d1Object.bytes.equals(rawBytes)).toBe(true);
      expect(d1Object.chunkSizes).toEqual([CHUNK_SIZE, rawBytes.byteLength - CHUNK_SIZE]);
      expect(d1Object.sha256).toBe(srcSha);

      const { createCloudApp } = await import('../src/index.ts');
      const { D1BookPackStore } = await import('../src/d1-pack-store.ts');
      const db = new D1Stub(dbPath);
      try {
        const store = new D1BookPackStore(db);
        const stored = await store.get(`packs/${packId}.glint.json`);
        expect(stored).not.toBeNull();
        expect(stored.size).toBe(rawBytes.byteLength);
        expect(stored.customMetadata).toMatchObject({ packId, packVersion: '1' });
        const storedBytes = Buffer.from(await stored.arrayBuffer());
        expect(storedBytes.equals(rawBytes)).toBe(true);
        expect(sha256Hex(storedBytes)).toBe(srcSha);

        const app = createCloudApp({ now: () => Date.UTC(2026, 0, 17, 4, 0, 0) });
        const env = {
          DB: db,
          BOOK_PACKS_BACKEND: 'd1',
          BOOTSTRAP_ADMIN_SECRET: 'publish-packs-d1-test-secret',
        };
        const bootRes = await app.request(
          'https://cloud.test/api/v1/auth/bootstrap',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              bootstrapSecret: 'publish-packs-d1-test-secret',
              clubName: '多分块测试书院',
              adminDisplayName: '院长',
            }),
          },
          env,
        );
        expect(bootRes.status).toBe(200);
        const bootJson = await bootRes.json();
        const token = bootJson.token;
        expect(token).toBeTruthy();

        const manifestRes = await app.request(
          'https://cloud.test/api/v1/packs/manifest',
          { headers: { Authorization: `Bearer ${token}` } },
          env,
        );
        expect(manifestRes.status).toBe(200);
        const manifestJson = await manifestRes.json();
        expect(manifestJson.packs.map((entry) => entry.packId)).toEqual([packId]);
        expect(manifestJson.packs[0].sizeBytes).toBe(rawBytes.byteLength);
        expect(manifestJson.packs[0].sha256).toBe(srcSha);

        const downloadRes = await app.request(
          `https://cloud.test/api/v1/packs/${packId}`,
          { headers: { Authorization: `Bearer ${token}` } },
          env,
        );
        expect(downloadRes.status).toBe(200);
        expect(downloadRes.headers.get('x-glint-pack-id')).toBe(packId);
        const downloaded = Buffer.from(await downloadRes.arrayBuffer());
        expect(downloaded.equals(rawBytes)).toBe(true);
        expect(sha256Hex(downloaded)).toBe(srcSha);
      } finally {
        db.close();
      }
    },
    240_000,
  );
});

describe('publish-packs CLI: --pack 增量更新保序', () => {
  it(
    '全量发布 3 本后单独 --pack 更新中间一本 v1→v2：D1 与 _dist 保持原编号顺序且 _dist/packs 补齐全部历史书包',
    async () => {
      const persistDir = preparePersistDir();
      const dirV1 = makeTempDir('glint-inc-v1-');
      const dirV2 = makeTempDir('glint-inc-v2-');
      const ids = ['book-22-alpha', 'book-23-beta', 'book-24-gamma'];
      for (const id of ids) {
        writeFileSync(
          join(dirV1, `${id}.glint.json`),
          JSON.stringify(buildValidPack(id, 1, { title: `${id} v1` })),
        );
      }
      const first = runCli(['--local', '--dir', dirV1, '--persist-to', persistDir]);
      expect(first.status, first.stderr || first.stdout).toBe(0);

      const dbPath = await findD1DbPath(persistDir);
      expect(dbPath).not.toBeNull();
      const rawDbFirst = await openSqlite(dbPath);
      let manifestV1;
      try {
        manifestV1 = await readD1ManifestRaw(rawDbFirst);
      } finally {
        rawDbFirst.close();
      }
      expect(manifestV1.packs.map((entry) => entry.packId)).toEqual(ids);
      const slotsById = Object.fromEntries(
        manifestV1.packs.map((entry) => [entry.packId, entry.updatedAtMs]),
      );

      const updatedId = ids[1];
      const updatedBytes = Buffer.from(
        JSON.stringify(buildValidPack(updatedId, 2, { title: `${updatedId} v2` })),
        'utf8',
      );
      writeFileSync(join(dirV2, `${updatedId}.glint.json`), updatedBytes);

      const incremental = runCli([
        '--local',
        '--dir',
        dirV2,
        '--pack',
        updatedId,
        '--persist-to',
        persistDir,
      ]);
      expect(incremental.status, incremental.stderr || incremental.stdout).toBe(0);

      const rawDb = await openSqlite(dbPath);
      try {
        const manifestV2 = await readD1ManifestRaw(rawDb);
        expect(manifestV2.packs.map((entry) => entry.packId)).toEqual(ids);
        expect(manifestV2.packs.map((entry) => entry.updatedAtMs)).toEqual(
          ids.map((id) => slotsById[id]),
        );
        const updatedEntry = manifestV2.packs.find((entry) => entry.packId === updatedId);
        expect(updatedEntry?.packVersion).toBe(2);
        expect(updatedEntry?.sizeBytes).toBe(updatedBytes.byteLength);
        expect(updatedEntry?.sha256).toBe(sha256Hex(updatedBytes));
      } finally {
        rawDb.close();
      }

      const distManifest = JSON.parse(
        readFileSync(join(dirV2, '_dist', 'manifest.json'), 'utf8'),
      );
      expect(distManifest.packs.map((entry) => entry.packId)).toEqual(ids);
      for (const id of ids) {
        const distFile = join(dirV2, '_dist', 'packs', `${id}.glint.json`);
        expect(existsSync(distFile)).toBe(true);
        const distBytes = readFileSync(distFile);
        const entry = distManifest.packs.find((candidate) => candidate.packId === id);
        expect(distBytes.byteLength).toBe(entry.sizeBytes);
        expect(sha256Hex(distBytes)).toBe(entry.sha256);
        if (id === updatedId) {
          expect(distBytes.equals(updatedBytes)).toBe(true);
        } else {
          expect(distBytes.equals(readFileSync(join(dirV1, `${id}.glint.json`)))).toBe(true);
        }
      }
    },
    240_000,
  );

  it(
    '既有顺序与 ID 字母序相反（pack-b → pack-a）时，多本 --pack 联合增量更新不误报且保持原序',
    async () => {
      const persistDir = preparePersistDir();
      const dir = makeTempDir('glint-inc-reverse-order-');
      const packA = 'book-22-order-a';
      const packB = 'book-23-order-b';

      writeFileSync(join(dir, `${packA}.glint.json`), JSON.stringify(buildValidPack(packA, 1, { title: 'A v1' })));
      writeFileSync(join(dir, `${packB}.glint.json`), JSON.stringify(buildValidPack(packB, 1, { title: 'B v1' })));

      // 先单独发布 packA，再单独发布 packB，使 D1 既有顺序为 packB（较新）→ packA（较旧），与字母序相反。
      const step1 = runCli(['--local', '--dir', dir, '--pack', packA, '--persist-to', persistDir]);
      expect(step1.status, step1.stderr || step1.stdout).toBe(0);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      const step2 = runCli(['--local', '--dir', dir, '--pack', packB, '--persist-to', persistDir]);
      expect(step2.status, step2.stderr || step2.stdout).toBe(0);

      // 同时将两本升到 v2 并一次 --pack packB,packA 增量更新：不得在 verifyD1Write 误判顺序失败。
      writeFileSync(join(dir, `${packA}.glint.json`), JSON.stringify(buildValidPack(packA, 2, { title: 'A v2' })));
      writeFileSync(join(dir, `${packB}.glint.json`), JSON.stringify(buildValidPack(packB, 2, { title: 'B v2' })));
      const step3 = runCli(['--local', '--dir', dir, '--pack', `${packB},${packA}`, '--persist-to', persistDir]);
      expect(step3.status, step3.stderr || step3.stdout).toBe(0);

      const dbPath = await findD1DbPath(persistDir);
      expect(dbPath).not.toBeNull();
      const rawDb = await openSqlite(dbPath);
      try {
        const manifest = await readD1ManifestRaw(rawDb);
        expect(manifest.packs.map((entry) => entry.packId)).toEqual([packB, packA]);
        expect(manifest.packs.map((entry) => entry.packVersion)).toEqual([2, 2]);
      } finally {
        rawDb.close();
      }
      const distManifest = JSON.parse(readFileSync(join(dir, '_dist', 'manifest.json'), 'utf8'));
      expect(distManifest.packs.map((entry) => entry.packId)).toEqual([packB, packA]);
    },
    240_000,
  );

  it('_dist 导出中途失败时保持既有 _dist 完好不被半覆盖，且不遗留暂存目录', () => {
    const dir = makeTempDir('glint-dist-atomic-');
    const packA = 'book-22-atomic-a';
    const packMissing = 'book-23-missing-legacy';
    const packABytesV1 = Buffer.from(JSON.stringify(buildValidPack(packA, 1, { title: '旧版 A' })), 'utf8');
    writeFileSync(join(dir, `${packA}.glint.json`), packABytesV1);
    const first = runCli(['--export-only', '--dir', dir]);
    expect(first.status, first.stderr || first.stdout).toBe(0);

    // 往既有 _dist/manifest.json 注入一个缺失源文件的历史条目，然后尝试发布新版 packA。
    const distManifestPath = join(dir, '_dist', 'manifest.json');
    const existingManifest = JSON.parse(readFileSync(distManifestPath, 'utf8'));
    existingManifest.packs.push({
      packId: packMissing,
      packVersion: 1,
      title: '缺失的历史书',
      author: '作者',
      kind: 'methodology',
      subtitle: null,
      summary: null,
      cover: {},
      questionCount: 2,
      objectiveQuestionCount: 2,
      chapterCount: 1,
      cardCount: 1,
      sizeBytes: 123,
      sha256: 'a'.repeat(64),
      updatedAtMs: 1_600_000_000_000,
    });
    const savedManifestRaw = `${JSON.stringify(existingManifest, null, 2)}\n`;
    writeFileSync(distManifestPath, savedManifestRaw, 'utf8');

    const packABytesV2 = Buffer.from(JSON.stringify(buildValidPack(packA, 2, { title: '新版 A' })), 'utf8');
    writeFileSync(join(dir, `${packA}.glint.json`), packABytesV2);
    const failed = runCli(['--export-only', '--dir', dir]);
    expect(failed.status).not.toBe(0);
    expect(`${failed.stderr}${failed.stdout}`).toContain('无法补齐 _dist 历史书包');

    // 既有 _dist/packs/packA 与 _dist/manifest.json 必须保持原样未被半覆盖，且无残余暂存目录。
    expect(readFileSync(join(dir, '_dist', 'packs', `${packA}.glint.json`)).equals(packABytesV1)).toBe(true);
    expect(readFileSync(distManifestPath, 'utf8')).toBe(savedManifestRaw);
    const leftovers = readdirSync(dir).filter((name) => name.startsWith('.glint-dist-'));
    expect(leftovers).toEqual([]);
  });
});

describe('publish-packs CLI: 版本防降级与历史云书包保留', () => {
  it(
    '云端已有 v2 时默认拒绝 v1 覆盖；--force 显式覆盖；非同名历史云书包保留不丢失',
    async () => {
      const persistDir = makeTempDir('glint-publish-downgrade-');
      const dirV2 = makeTempDir('glint-packs-v2-');
      const dirV1 = makeTempDir('glint-packs-v1-');

      writeFileSync(
        join(dirV2, `${BOOK_22_ID}.glint.json`),
        JSON.stringify(buildValidPack(BOOK_22_ID, 2, { title: '降级测试 v2' })),
      );
      const legacyBytes = Buffer.from(
        JSON.stringify(buildValidPack('legacy-cloud-pack', 1, { title: '历史云端书' })),
        'utf8',
      );
      writeFileSync(join(dirV2, 'legacy-cloud-pack.glint.json'), legacyBytes);
      const first = runCli(['--local', '--dir', dirV2, '--persist-to', persistDir]);
      expect(first.status, first.stderr || first.stdout).toBe(0);

      writeFileSync(
        join(dirV1, `${BOOK_22_ID}.glint.json`),
        JSON.stringify(buildValidPack(BOOK_22_ID, 1, { title: '降级测试 v1' })),
      );
      const downgrade = runCli(['--local', '--dir', dirV1, '--persist-to', persistDir]);
      expect(downgrade.status).not.toBe(0);
      expect(`${downgrade.stderr}${downgrade.stdout}`).toContain('版本降级拦截');

      const forced = runCli(['--local', '--dir', dirV1, '--persist-to', persistDir, '--force']);
      expect(forced.status, forced.stderr || forced.stdout).toBe(0);

      const dbPath = await findD1DbPath(persistDir);
      expect(dbPath).not.toBeNull();
      const rawDb = await openSqlite(dbPath);
      try {
        const manifest = await readD1ManifestRaw(rawDb);
        const byPackId = new Map(manifest.packs.map((entry) => [entry.packId, entry]));
        expect(byPackId.get(BOOK_22_ID)?.packVersion).toBe(1);
        expect(byPackId.get('legacy-cloud-pack')?.packVersion).toBe(1);
        expect(manifest.packs.map((entry) => entry.packId)).toEqual([BOOK_22_ID, 'legacy-cloud-pack']);
        // 非同名历史云书包对象仍在 D1 对象表中。
        const legacyMeta = rawDb
          .prepare("SELECT size_bytes FROM d1_book_pack_objects WHERE object_key = 'packs/legacy-cloud-pack.glint.json'")
          .get();
        expect(legacyMeta).toBeTruthy();
        expect(Number(legacyMeta.size_bytes)).toBeGreaterThan(0);
      } finally {
        rawDb.close();
      }

      // 历史书包必须在 dirV1/_dist/packs 中完整补齐且与源字节 100% 一致。
      const legacyDistPath = join(dirV1, '_dist', 'packs', 'legacy-cloud-pack.glint.json');
      expect(existsSync(legacyDistPath)).toBe(true);
      expect(readFileSync(legacyDistPath).equals(legacyBytes)).toBe(true);
      const distManifest = JSON.parse(
        readFileSync(join(dirV1, '_dist', 'manifest.json'), 'utf8'),
      );
      expect(distManifest.packs.map((entry) => entry.packId)).toEqual([
        BOOK_22_ID,
        'legacy-cloud-pack',
      ]);
      const distLegacyEntry = distManifest.packs.find(
        (entry) => entry.packId === 'legacy-cloud-pack',
      );
      expect(distLegacyEntry.sizeBytes).toBe(legacyBytes.byteLength);
      expect(distLegacyEntry.sha256).toBe(sha256Hex(legacyBytes));
    },
    240_000,
  );
});

describe('publish-packs CLI: Admin HTTP 模式', () => {
  it('逆序 PUT（book-30 → book-22）后云端与 _dist manifest 顺序为 book-22 → book-30', async () => {
    const adminToken = 'http-test-admin-token';
    const entries = new Map();
    const putOrder = [];
    let serverNowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    let manifestUpdatedAtMs = serverNowMs;

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const respond = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== `Bearer ${adminToken}`) {
        respond(401, { ok: false, errorCode: 'auth.unauthorized' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/packs/manifest') {
        const packs = [...entries.values()].sort(
          (a, b) => b.updatedAtMs - a.updatedAtMs || a.packId.localeCompare(b.packId),
        );
        respond(200, { ok: true, updatedAtMs: manifestUpdatedAtMs, packs });
        return;
      }
      const putMatch = /^\/api\/v1\/admin\/packs\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'PUT' && putMatch !== null) {
        const packId = decodeURIComponent(putMatch[1]);
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const rawBytes = Buffer.concat(chunks);
          let parsed;
          try {
            parsed = JSON.parse(rawBytes.toString('utf8'));
          } catch {
            respond(400, { ok: false, errorCode: 'import.glint_json_invalid' });
            return;
          }
          if (parsed?.packId !== packId) {
            respond(400, { ok: false, errorCode: 'import.pack_id_mismatch' });
            return;
          }
          serverNowMs += 1000;
          manifestUpdatedAtMs = serverNowMs;
          const objectiveQuestionCount = (parsed.questions ?? []).filter(
            (question) => question.type === 'single_choice' || question.type === 'true_false',
          ).length;
          const entry = {
            packId,
            packVersion: parsed.packVersion,
            title: parsed.book?.title ?? '',
            author: parsed.book?.author ?? '',
            kind: parsed.book?.kind ?? 'methodology',
            subtitle: parsed.book?.subtitle ?? null,
            summary: parsed.book?.summary ?? null,
            cover: parsed.book?.cover ?? {},
            questionCount: (parsed.questions ?? []).length,
            objectiveQuestionCount,
            chapterCount: (parsed.chapters ?? []).length,
            cardCount: (parsed.knowledgeCards ?? []).length,
            sizeBytes: rawBytes.byteLength,
            sha256: sha256Hex(rawBytes),
            updatedAtMs: serverNowMs,
          };
          entries.set(packId, entry);
          putOrder.push(packId);
          respond(200, { ok: true, entry });
        });
        return;
      }
      respond(404, { ok: false, errorCode: 'not_found' });
    });

    const dir = makeTempDir('glint-http-packs-');
    for (const packId of CLOUD_BOOK_IDS) {
      writeFileSync(
        join(dir, `${packId}.glint.json`),
        JSON.stringify(buildValidPack(packId, 1, { title: `HTTP 测试 ${packId}` })),
      );
    }

    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const cli = await runCliAsync(['--dir', dir, '--api-url', baseUrl, '--admin-token', adminToken]);
      expect(cli.status, cli.stderr || cli.stdout).toBe(0);
      expect(putOrder).toEqual([...CLOUD_BOOK_IDS].reverse());
      expect(cli.stdout).toContain(`[http] PUT ${BOOK_30_ID}`);
      expect(cli.stdout).toContain(`[http] PUT ${BOOK_27_ID}`);
      expect(cli.stdout).toContain(`[http] PUT ${BOOK_22_ID}`);

      const cloudOrder = [...entries.values()]
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.packId.localeCompare(b.packId))
        .map((entry) => entry.packId);
      expect(cloudOrder).toEqual(CLOUD_BOOK_IDS);

      const distManifest = JSON.parse(readFileSync(join(dir, '_dist', 'manifest.json'), 'utf8'));
      expect(distManifest.packs.map((entry) => entry.packId)).toEqual(CLOUD_BOOK_IDS);
      for (const packId of CLOUD_BOOK_IDS) {
        const distBytes = readFileSync(join(dir, '_dist', 'packs', `${packId}.glint.json`));
        expect(distBytes.equals(readFileSync(join(dir, `${packId}.glint.json`)))).toBe(true);
      }
    } finally {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    }
  }, 120_000);

  it('HTTP 预读云端 manifest 失败直接报错中止且零 PUT', async () => {
    const adminToken = 'http-test-admin-token';
    let putCount = 0;
    const server = createServer((req, res) => {
      if (req.method === 'PUT') putCount += 1;
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, errorCode: 'sync.failed_retry' }));
    });
    const dir = makeTempDir('glint-http-preload-fail-');
    const packId = 'book-22-http-a';
    writeFileSync(
      join(dir, `${packId}.glint.json`),
      JSON.stringify(buildValidPack(packId, 1)),
    );
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const cli = await runCliAsync(['--dir', dir, '--api-url', baseUrl, '--admin-token', adminToken]);
      expect(cli.status).not.toBe(0);
      expect(`${cli.stderr}${cli.stdout}`).toContain('拉取云端 manifest 失败');
      expect(putCount).toBe(0);
    } finally {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    }
  }, 120_000);

  it('HTTP --force 遇云端更高版本拒绝降级且零上传', async () => {
    const adminToken = 'http-test-admin-token';
    const packId = 'book-22-http-downgrade';
    let putCount = 0;
    const server = createServer((req, res) => {
      if (req.method === 'PUT') putCount += 1;
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/packs/manifest') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          updatedAtMs: 1_700_000_000_000,
          packs: [{ packId, packVersion: 2, updatedAtMs: 1_700_000_000_000 }],
        }));
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false }));
    });
    const dir = makeTempDir('glint-http-downgrade-');
    writeFileSync(
      join(dir, `${packId}.glint.json`),
      JSON.stringify(buildValidPack(packId, 1)),
    );
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const cli = await runCliAsync([
        '--dir', dir,
        '--api-url', baseUrl,
        '--admin-token', adminToken,
        '--force',
      ]);
      expect(cli.status).not.toBe(0);
      expect(`${cli.stderr}${cli.stdout}`).toContain('Admin HTTP 接口不支持强制降级');
      expect(putCount).toBe(0);
    } finally {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    }
  }, 120_000);

  it('HTTP 中途上传失败列出已成功提交与尚未提交的 packId', async () => {
    const adminToken = 'http-test-admin-token';
    const ids = ['book-22-http-a', 'book-23-http-b', 'book-24-http-c'];
    const failingId = ids[1];
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/packs/manifest') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, updatedAtMs: null, packs: [] }));
        return;
      }
      const putMatch = /^\/api\/v1\/admin\/packs\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'PUT' && putMatch !== null) {
        const packId = decodeURIComponent(putMatch[1]);
        req.on('data', () => {});
        req.on('end', () => {
          if (packId === failingId) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, errorCode: 'sync.failed_retry' }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true }));
          }
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false }));
    });
    const dir = makeTempDir('glint-http-midfail-');
    for (const id of ids) {
      writeFileSync(join(dir, `${id}.glint.json`), JSON.stringify(buildValidPack(id, 1)));
    }
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const cli = await runCliAsync(['--dir', dir, '--api-url', baseUrl, '--admin-token', adminToken]);
      expect(cli.status).not.toBe(0);
      const output = `${cli.stderr}${cli.stdout}`;
      // 逆序上传：book-24-http-c 确认成功 → book-23-http-b 当前失败（状态未知），book-22-http-a 尚未发送。
      expect(output).toContain('已确认提交：book-24-http-c');
      expect(output).toContain(`当前失败（状态未知）：${failingId}`);
      expect(output).toContain('尚未发送：book-22-http-a');
    } finally {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    }
  }, 120_000);
});
