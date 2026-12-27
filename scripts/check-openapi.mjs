// Fails if partner-api/v2/openapi.yaml or a Partner API page (partner-api/**/*.mdx) mentions anything we
// keep out of the public reference, or if the docs site could send a live request from the API Reference tab
// or an endpoint page, or if an endpoint page doesn't render from the spec.
//
//   node scripts/check-openapi.mjs [spec] [docs.json] [pages dir]
//
// The terms are hashed so that this public file doesn't spell out things we don't document.
// That stops someone reading them off, not someone confirming a good guess. The plain list is
// on CAT-923. A term is lowercase with its separators removed, and is matched against each word
// of the file and each pair of adjacent words, across line breaks. It doesn't match inside a
// longer word, so add a new form of a term to the list.
//
// Only the Partner API pages are scanned: the legal and product pages use some of these words in
// their ordinary sense (a privacy policy talks about fraud), and they aren't part of the API reference.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEEP_OUT = new Set([
  '1ca8f24d66e99708', '2e6505c2f1cf0b7e', 'ca7fcb0e8f745e92',
  '49213055a243ac0a', '95d2def44fdc9f8f', '0aed7e3e032ea3f7',
  '4f6cb298555b90a7', '3d42b3ef2a38a10d', 'f02b95ed0b00ce45',
  '4e598cc1b984aa97', '66e6d5903c1e1854', '45c5dcd92541f65f',
  'ce2a9aad0c222ea8', '545875ce51049705', '9b2abfc29cc47494',
  '5c8ad06ea12c3b69', 'ef7797e13d3a7552', '2d6f8dacee836926',
  '6ef348bad176415e', '47eeb2eac350e192', '4f69d3d8b502a5b8',
  '5d0105590ae2c809', '9fb50a3aaed3cae4',
]);
const NO_LIVE_CALLS = new Set(['simple', 'none']);

const root = fileURLToPath(new URL('..', import.meta.url));
const specPath = process.argv[2] ?? join(root, 'partner-api/v2/openapi.yaml');
const configPath = process.argv[3] ?? join(root, 'docs.json');
const pagesDir = process.argv[4] ?? join(root, 'partner-api');
const hash = (term) => createHash('sha256').update(term).digest('hex').slice(0, 16);
const failures = [];

function keepOut(label, text) {
  const words = [];
  text.split('\n').forEach((line, i) => {
    for (const word of line.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) words.push({ word, line: i + 1 });
  });
  words.forEach(({ word, line }, w) => {
    for (const term of words[w + 1] ? [word, word + words[w + 1].word] : [word]) {
      if (KEEP_OUT.has(hash(term))) failures.push(`${label} line ${line}: keep-out term "${term}"`);
    }
  });
}

// The spec: keep-out terms, and page or tool overrides (x-mint can turn a page's playground on, x-mcp a docs-site tool).
const spec = readFileSync(specPath, 'utf8');
spec.split('\n').forEach((line, i) => {
  if (/\bx-(mint|mcp)\b|\bplayground\b/i.test(line)) failures.push(`spec line ${i + 1}: live-call override`);
});
keepOut('spec', spec);

// The pages: keep-out terms, and a page's own `playground:` frontmatter, which overrides docs.json for that page.
function mdxFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return mdxFiles(path);
    return name.endsWith('.mdx') ? [path] : [];
  });
}
const pages = mdxFiles(pagesDir);
for (const page of pages) {
  const label = relative(root, page);
  const text = readFileSync(page, 'utf8');
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const playground = /^playground:\s*['"]?([a-z]+)/m.exec(frontmatter)?.[1];
  if (playground && !NO_LIVE_CALLS.has(playground)) failures.push(`${label}: frontmatter playground is ${playground}`);
  keepOut(label, text);
}

// Endpoint pages render their parameters and responses from the spec, so it is the one place they are written:
// each page names a spec operation with `openapi:`, and carries no hand-written field lists that could drift from it.
const operations = new Set();
let inPaths = false;
let path;
for (const line of spec.split('\n')) {
  if (/^\S/.test(line)) inPaths = line.startsWith('paths:');
  else if (inPaths && /^ {2}\/\S*:\s*$/.test(line)) path = line.trim().slice(0, -1);
  else if (inPaths && path && /^ {4}(get|put|post|patch|delete):/.test(line)) operations.add(`${line.trim().split(':')[0].toUpperCase()} ${path}`);
}
const endpointsDir = join(pagesDir, 'v2/endpoints');
for (const page of pages.filter((p) => p.startsWith(endpointsDir))) {
  const label = relative(root, page);
  const text = readFileSync(page, 'utf8');
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const operation = /^openapi:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(frontmatter)?.[1];
  if (/^api:/m.test(frontmatter)) failures.push(`${label}: uses \`api:\` frontmatter; use \`openapi: "METHOD /path"\` so the page renders from the spec`);
  else if (!operation) failures.push(`${label}: no \`openapi:\` frontmatter`);
  else if (!operations.has(operation)) failures.push(`${label}: \`openapi: ${operation}\` is not an operation in the spec`);
  for (const tag of ['ParamField', 'ResponseField', 'Expandable']) {
    if (text.includes(`<${tag}`)) failures.push(`${label}: hand-written <${tag}>; describe the field in the spec instead`);
  }
}
if (operations.size === 0) failures.push('spec: found no operations under paths');

const display = JSON.parse(readFileSync(configPath, 'utf8')).api?.playground?.display;
if (!NO_LIVE_CALLS.has(display)) failures.push(`docs.json: api.playground.display is ${display ?? 'unset, which means interactive'}`);

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`openapi spec and ${pages.length} Partner API pages: no keep-out terms, no live calls`);
