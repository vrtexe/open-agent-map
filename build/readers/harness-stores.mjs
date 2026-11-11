// Reader for agent-harness extension stores: Gemini CLI extensions and Pi packages (npm).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = 'harness-stores';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'cache', ID);
const DATA = join(ROOT, 'data', `${ID}.jsonl`);
const DAY_MS = 24 * 3600 * 1000;
const PAUSE_MS = 300;
const MAX_REQUESTS = 2000;
const PI_PAGE = 250;

let requests = 0;
let pages = 0;
let errors = 0;
let networkCalls = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, cacheName) {
  mkdirSync(CACHE, { recursive: true });
  const file = join(CACHE, cacheName);
  if (existsSync(file) && Date.now() - statSync(file).mtimeMs < DAY_MS) {
    pages++;
    return JSON.parse(readFileSync(file, 'utf8'));
  }
  for (let attempt = 0; attempt <= 2; attempt++) {
    if (requests >= MAX_REQUESTS) throw new Error('request cap reached');
    if (networkCalls > 0) await sleep(PAUSE_MS);
    requests++;
    networkCalls++;
    let res;
    try {
      res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(60000) });
    } catch (e) {
      if (attempt === 2) throw e;
      await sleep(5000 * (attempt + 1));
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      if (attempt === 2) throw new Error(`${url}: HTTP ${res.status}`);
      const told = Number(res.headers.get('retry-after'));
      await sleep(Math.max(Number.isFinite(told) ? told : 0, 5) * 1000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const text = await res.text();
    const data = JSON.parse(text);
    writeFileSync(file, text);
    pages++;
    return data;
  }
  throw new Error(`${url}: no response`);
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s) => (s.length > 300 ? `${s.slice(0, 297).trimEnd()}...` : s);
const day = (iso) => (iso ? String(iso).slice(0, 10) : undefined);

// owner/name in lower case when the URL points at GitHub, else null.
function githubRepo(url) {
  const m = String(url ?? '').match(/github\.com[/:]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:[/#?].*)?$/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

function entry(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') out[k] = v;
  return out;
}

// Gemini CLI: the gallery's own JSON feed, one row per extension (ids can repeat; keep the latest).
async function geminiExtensions() {
  const rows = await getJson('https://geminicli.com/extensions.json', 'gemini-extensions.json');
  const latest = new Map();
  for (const x of rows) {
    const prev = latest.get(x.id);
    if (!prev || String(x.lastUpdated ?? '') > String(prev.lastUpdated ?? '')) latest.set(x.id, x);
  }
  return [...latest.values()].map((x) => {
    const repo = githubRepo(x.url) ?? (x.fullName ? String(x.fullName).toLowerCase() : undefined);
    return entry({
      name: clean(x.extensionName) || clean(x.id),
      url: x.url,
      repo,
      type: 'plugin',
      category: 'Gemini CLI extensions',
      description: clip(clean(x.extensionDescription) || clean(x.repoDescription)),
      source: ID,
      stars: typeof x.stars === 'number' ? x.stars : undefined,
      updated: day(x.lastUpdated),
    });
  });
}

// Pi: packages published to npm with the pi-package keyword (npm search is the registry index).
// npm search serves at most about 5250 hits per query and repeats the last page after that, so stop
// at the first page with no new names.
async function piPackages() {
  const out = [];
  const seen = new Set();
  for (let from = 0; ; from += PI_PAGE) {
    const d = await getJson(
      `https://registry.npmjs.org/-/v1/search?text=keywords:pi-package&size=${PI_PAGE}&from=${from}`,
      `pi-npm-search-from-${from}.json`,
    );
    let fresh = 0;
    for (const o of d.objects) {
      const p = o.package;
      if (seen.has(p.name)) continue;
      seen.add(p.name);
      fresh++;
      const keywords = (p.keywords ?? []).map((k) => String(k).toLowerCase());
      const repo = githubRepo(p.links?.repository);
      const isSkill = /skill/i.test(`${p.name} ${keywords.join(' ')}`) && !keywords.includes('extension');
      out.push(
        entry({
          name: p.name,
          url: repo ? `https://github.com/${repo}` : p.links?.npm ?? `https://www.npmjs.com/package/${p.name}`,
          repo: repo ?? undefined,
          type: isSkill ? 'skill' : 'plugin',
          category: 'Pi packages',
          description: clip(clean(p.description)),
          source: ID,
          downloads: typeof o.downloads?.monthly === 'number' ? o.downloads.monthly : undefined,
          updated: day(p.date ?? o.updated),
        }),
      );
    }
    if (fresh === 0 || d.objects.length < PI_PAGE || from + PI_PAGE >= d.total) break;
  }
  return out;
}

async function main() {
  const entries = [];
  for (const source of [geminiExtensions, piPackages]) {
    try {
      entries.push(...(await source()));
    } catch (e) {
      errors++;
      console.error(`${ID}: ${source.name}: ${e.message}`);
    }
  }
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  writeFileSync(DATA, entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
  console.error(`${ID}: ${entries.length} entries, ${pages} pages, ${errors} errors`);
}

main().catch((e) => {
  errors++;
  console.error(`${ID}: ${e.message}`);
  console.error(`${ID}: 0 entries, ${pages} pages, ${errors} errors`);
});
