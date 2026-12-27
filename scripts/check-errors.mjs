// Fails if the error codes the docs publish drift apart:
//
//   1. errors.mdx: the "Every code" and "MCP server codes" tables must list exactly the spec's `ErrorCode` enum.
//   2. CatchBack: the "Every code" table must list exactly the codes, at the same statuses, as CatchBack's
//      error catalog (generated from §3 of its partner-api-v2-guide.md), and the "Why a pack was refunded"
//      table in orders.mdx exactly its refund reasons. Both files are read at the commit scripts/catchback.lock.json
//      pins: bump `ref` there when a CatchBack change to the codes merges.
//   3. Pages: a backticked UPPER_SNAKE word in an .mdx page, or a `"code"` in a page's JSON example, must be a
//      code from (1) or (2). The changelog is skipped: it names codes that have since been retired.
//
//   node scripts/check-errors.mjs [--catchback-dir <CatchBack checkout>] [--require-catchback]
//
// CatchBack is private. Its files are fetched from GitHub with CATCHBACK_TOKEN (a read-only token), else
// GITHUB_TOKEN, else `gh auth token`; or read from a local checkout with --catchback-dir. With none of those,
// check 2 is skipped with a warning, or fails with --require-catchback.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SPEC = join(root, 'partner-api/v2/openapi.yaml');
const ERRORS = join(root, 'partner-api/v2/errors.mdx');
const ORDERS = join(root, 'partner-api/v2/orders.mdx');
const LOCK = JSON.parse(readFileSync(join(root, 'scripts/catchback.lock.json'), 'utf8'));
const SKIP_PAGES = new Set(['partner-api/v2/changelog.mdx']);
/** Backticked UPPER_SNAKE words in the pages that aren't codes, with why. */
const NOT_CODES = new Map([
  ['CATCHBACK_KEY', 'environment variable in the examples'],
  ['CATCHBACK_BASE_URL', 'environment variable in the examples'],
]);

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const failures = [];
const warn = (msg) => console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'WARNING: '}${msg}`);
const rel = (path) => relative(root, path);
const list = (codes) => [...codes].sort().join(', ');

/** The lines of a page's `## heading` section, up to the next `## `. */
function section(text, heading, file) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start < 0) throw new Error(`${rel(file)}: no "## ${heading}" section`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** `| \`CODE\` | ... |` rows: code -> the cells after it, one array per row. */
function codeRows(lines) {
  const rows = new Map();
  for (const line of lines) {
    const m = /^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|(.*)\|\s*$/.exec(line);
    if (!m) continue;
    if (!rows.has(m[1])) rows.set(m[1], []);
    rows.get(m[1]).push(m[2].split('|').map((c) => c.trim()));
  }
  return rows;
}

function diff(a, b, aName, bName) {
  const missing = [...a].filter((c) => !b.has(c));
  if (missing.length) failures.push(`in ${aName} but not ${bName}: ${list(missing)}`);
}

// 1. errors.mdx against the spec's ErrorCode enum.
const errorsText = readFileSync(ERRORS, 'utf8');
const mainRows = codeRows(section(errorsText, 'Every code', ERRORS));
const mcpRows = codeRows(section(errorsText, 'MCP server codes', ERRORS));
/** code -> { statuses: Set<number>, varies: boolean } from the "Every code" table. */
const published = new Map();
for (const [code, rows] of mainRows) {
  const entry = { statuses: new Set(), varies: false };
  for (const [status] of rows) {
    const n = /^`?(\d{3})`?$/.exec(status);
    if (n) entry.statuses.add(Number(n[1]));
    else entry.varies = true;
  }
  published.set(code, entry);
}

const enumBlock = /^ {4}ErrorCode:\n[\s\S]*?^ {6}enum:\n((?: {8}- .*\n)+)/m.exec(readFileSync(SPEC, 'utf8'));
if (!enumBlock) throw new Error(`${rel(SPEC)}: no components.schemas.ErrorCode enum`);
const specCodes = new Set(enumBlock[1].trim().split('\n').map((l) => l.replace(/^\s*-\s*/, '').replace(/['"]/g, '').trim()));
const errorsCodes = new Set([...mainRows.keys(), ...mcpRows.keys()]);
diff(errorsCodes, specCodes, 'errors.mdx', 'the spec\'s ErrorCode enum');
diff(specCodes, errorsCodes, 'the spec\'s ErrorCode enum', 'errors.mdx');

const refundRows = codeRows(section(readFileSync(ORDERS, 'utf8'), 'Why a pack was refunded', ORDERS));
const refundCodes = new Set(refundRows.keys());
if (refundCodes.size === 0) failures.push('orders.mdx: the "Why a pack was refunded" table lists no codes');

// 2. CatchBack, at the pinned commit.
function catchbackToken() {
  if (process.env.CATCHBACK_TOKEN) return process.env.CATCHBACK_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.CI) return undefined;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readCatchback(path) {
  const dir = option('--catchback-dir');
  if (dir) return readFileSync(join(dir, path), 'utf8');
  const token = catchbackToken();
  if (!token) return undefined;
  const url = `https://api.github.com/repos/${LOCK.repo}/contents/${path}?ref=${LOCK.ref}`;
  const res = await fetch(url, { headers: { accept: 'application/vnd.github.raw', authorization: `Bearer ${token}`, 'user-agent': 'catchback-docs-check-errors' } });
  if (!res.ok) throw new Error(`${LOCK.repo}@${LOCK.ref.slice(0, 12)} ${path}: HTTP ${res.status}`);
  return res.text();
}

const catalogText = await readCatchback(LOCK.errorCatalog);
let catalogCodes = new Set();
if (catalogText === undefined) {
  const msg = `skipped the comparison with ${LOCK.repo}: no CATCHBACK_TOKEN, GITHUB_TOKEN, gh login or --catchback-dir`;
  if (args.includes('--require-catchback')) failures.push(msg);
  else warn(msg);
} else {
  const at = `CatchBack's ${LOCK.errorCatalog.split('/').pop()} (${option('--catchback-dir') ? 'local checkout' : LOCK.ref.slice(0, 12)})`;
  const body = /export const ERROR_CATALOG[^=]*=\s*(\{[\s\S]*\});?\s*$/.exec(catalogText);
  if (!body) throw new Error(`${LOCK.errorCatalog}: not the generated ERROR_CATALOG object this script reads`);
  const catalog = JSON.parse(body[1]);
  catalogCodes = new Set(Object.keys(catalog));
  diff(published.keys(), catalogCodes, 'errors.mdx "Every code"', at);
  diff(catalogCodes, new Set(published.keys()), at, 'errors.mdx "Every code"');
  for (const [code, entry] of published) {
    const want = catalog[code];
    if (!want) continue;
    const ours = [...entry.statuses].sort((x, y) => x - y).join('/') + (entry.varies ? ' + worded' : '');
    const theirs = [...want.statuses].sort((x, y) => x - y).join('/') + (want.statusVaries ? ' + worded' : '');
    if (ours !== theirs) failures.push(`${code}: errors.mdx gives status ${ours || 'none'}, ${at} gives ${theirs || 'none'}`);
  }

  const reasonsText = await readCatchback(LOCK.refundReasons);
  const reasons = /REFUND_REASONS\s*=\s*\[([^\]]*)\]/.exec(reasonsText ?? '');
  if (!reasons) throw new Error(`${LOCK.refundReasons}: no REFUND_REASONS array`);
  const reasonCodes = new Set([...reasons[1].matchAll(/'([A-Z0-9_]+)'|"([A-Z0-9_]+)"/g)].map((m) => m[1] ?? m[2]));
  diff(refundCodes, reasonCodes, 'orders.mdx "Why a pack was refunded"', `CatchBack's REFUND_REASONS (${LOCK.ref.slice(0, 12)})`);
  diff(reasonCodes, refundCodes, `CatchBack's REFUND_REASONS (${LOCK.ref.slice(0, 12)})`, 'orders.mdx "Why a pack was refunded"');
}

// 3. Codes named in the pages.
const known = new Set([...specCodes, ...errorsCodes, ...catalogCodes, ...refundCodes, ...NOT_CODES.keys()]);
function mdxFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    if (name.startsWith('.') || name === 'node_modules') return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return mdxFiles(path);
    return name.endsWith('.mdx') ? [path] : [];
  });
}
let pages = 0;
for (const page of mdxFiles(root)) {
  if (SKIP_PAGES.has(rel(page))) continue;
  pages++;
  const stale = new Map();
  const note = (code, line) => { if (!known.has(code) && !stale.has(code)) stale.set(code, line); };
  let fenced = false;
  readFileSync(page, 'utf8').split('\n').forEach((line, i) => {
    if (/^\s*```/.test(line)) { fenced = !fenced; return; }
    if (fenced) {
      // Every error code has an underscore; a discount code in an example ("code": "WINTER7") doesn't.
      for (const m of line.matchAll(/"code"\s*:\s*"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)"/g)) note(m[1], i + 1);
      return;
    }
    for (const span of line.matchAll(/`([^`]+)`/g)) {
      for (const m of span[1].matchAll(/(?<![\w$.])([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) note(m[1], i + 1);
    }
  });
  for (const [code, line] of stale) failures.push(`${rel(page)} line ${line}: \`${code}\` is not an error code or a failure_reason code`);
}

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`error codes: errors.mdx, the spec's ErrorCode enum${catalogText === undefined ? '' : ' and CatchBack'} agree; ${pages} pages name only real codes`);
