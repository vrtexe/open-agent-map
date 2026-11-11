// Reader for the npm registry: keyword search plus last-month downloads.
// Writes data/npm.jsonl. Standard library only.
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = 'npm';
const CACHE = join(ROOT, 'cache', SOURCE);
const DATA = join(ROOT, 'data', `${SOURCE}.jsonl`);
const TTL_MS = 24 * 60 * 60 * 1000;
const PAUSE_MS = 200;
const PAGE = 250;
const MAX_RESULTS = 5000; // per keyword query, as the contract states
const BULK_SIZE = 128;
const SCOPED_CALL_CAP = 1500;
// Scoped packages cost one call each, so only those the search index shows at 5000+ monthly downloads are looked up.
const SCOPED_MIN_SEARCH_MONTHLY = 5000;

const TYPES = [
  ['mcp', ['mcp', 'mcp-server', 'modelcontextprotocol', 'model-context-protocol']],
  ['plugin', ['claude-code-plugin', 'opencode-plugin', 'opencode', 'gemini-cli-extension', 'codex-plugin']],
  ['agent', ['claude-code', 'coding-agent', 'agent-client-protocol', 'acp']],
  ['skill', ['agent-skills', 'claude-skills']],
  ['framework', ['ai-agent-framework', 'agent-framework']],
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stats = { pages: 0, errors: 0, bulkCalls: 0, singleCalls: 0 };
const notes = [];

// One network call with retries: 2 retries, honours retry-after. Returns {status, body} or null.
async function fetchJson(url) {
  let wait = 1000;
  for (let attempt = 0; attempt < 3; attempt++) {
    await sleep(PAUSE_MS);
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (res.status === 404) return { status: 404, body: null };
      if (res.ok) return { status: res.status, body: await res.json() };
      const retryAfter = Number(res.headers.get('retry-after'));
      if (retryAfter > 0) wait = retryAfter * 1000;
    } catch {
      // network error: retry below
    }
    if (attempt < 2) {
      await sleep(wait);
      wait *= 2;
    }
  }
  stats.errors++;
  return null;
}

// Search pages are cached per keyword and offset; a 24 h cache avoids refetching on rerun.
async function cachedJson(file, url) {
  const path = join(CACHE, file);
  try {
    const info = await stat(path);
    if (Date.now() - info.mtimeMs < TTL_MS) return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    // no usable cache file
  }
  const got = await fetchJson(url);
  if (!got) return null;
  await writeFile(path, JSON.stringify(got));
  return got;
}

async function searchKeyword(keyword) {
  const objects = [];
  let total = 0;
  for (let from = 0; from < MAX_RESULTS; from += PAGE) {
    const url = `https://registry.npmjs.org/-/v1/search?text=keywords:${keyword}&size=${PAGE}&from=${from}`;
    const got = await cachedJson(`search-${keyword}-${from}.json`, url);
    if (!got || !got.body) {
      notes.push(`${keyword}: search page from=${from} failed, stopped early`);
      break;
    }
    stats.pages++;
    total = got.body.total ?? total;
    const page = got.body.objects ?? [];
    objects.push(...page);
    if (page.length < PAGE || from + PAGE >= total) break;
  }
  const hitLimit = total > MAX_RESULTS;
  if (hitLimit) notes.push(`${keyword}: hit the ${MAX_RESULTS} result limit (total ${total})`);
  return { objects, total, hitLimit };
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await readFile(join(CACHE, file), 'utf8'));
  } catch {
    return null;
  }
}

// Downloads cache: name -> { downloads: number|null, at: ms }.
async function fetchDownloads(unscoped, scoped, cache, save) {
  const isFresh = (name) => cache[name] && Date.now() - cache[name].at < TTL_MS;
  const todoBulk = unscoped.filter((name) => !isFresh(name));
  for (let i = 0; i < todoBulk.length; i += BULK_SIZE) {
    const batch = todoBulk.slice(i, i + BULK_SIZE);
    stats.bulkCalls++;
    const got = await fetchJson(`https://api.npmjs.org/downloads/point/last-month/${batch.join(',')}`);
    if (!got || !got.body) continue;
    for (const name of batch) {
      const entry = got.body[name];
      cache[name] = { downloads: entry && typeof entry.downloads === 'number' ? entry.downloads : null, at: Date.now() };
    }
    await save();
  }
  const todoScoped = scoped.filter((name) => !isFresh(name));
  const scopedLimited = todoScoped.slice(0, SCOPED_CALL_CAP);
  if (todoScoped.length > SCOPED_CALL_CAP) notes.push(`scoped downloads: ${todoScoped.length - SCOPED_CALL_CAP} skipped by the ${SCOPED_CALL_CAP} call cap`);
  for (const name of scopedLimited) {
    stats.singleCalls++;
    const got = await fetchJson(`https://api.npmjs.org/downloads/point/last-month/${name}`);
    if (!got) continue;
    cache[name] = { downloads: got.body && typeof got.body.downloads === 'number' ? got.body.downloads : null, at: Date.now() };
    if (stats.singleCalls % 100 === 0) await save();
  }
  await save();
}

function parseGithubRepo(repository) {
  const raw = typeof repository === 'string' ? repository : repository?.url;
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^git\+/, '').replace(/\.git$/, '').replace(/\/$/, '');
  const m = cleaned.match(/^(?:https?:\/\/|git:\/\/|ssh:\/\/git@|git@)?github\.com[:/]([^/\s]+)\/([^/\s#?]+)/i);
  if (!m) return null;
  return { owner: m[1], name: m[2].replace(/\.git$/, '') };
}

function plainDescription(text) {
  const flat = (text ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > 300 ? `${flat.slice(0, 297).trimEnd()}...` : flat;
}

function buildEntry(name, type, category, obj, downloadsCache) {
  const pkg = obj.package;
  const gh = parseGithubRepo(pkg.links?.repository);
  const repo = gh ? `${gh.owner}/${gh.name}`.toLowerCase() : null;
  const entry = {
    name,
    url: gh ? `https://github.com/${gh.owner}/${gh.name}` : `https://www.npmjs.com/package/${name}`,
  };
  if (repo) entry.repo = repo;
  entry.type = type;
  entry.category = category;
  entry.description = plainDescription(pkg.description);
  entry.source = SOURCE;
  const dl = downloadsCache[name]?.downloads;
  if (typeof dl === 'number') entry.downloads = dl;
  if (pkg.date) entry.updated = pkg.date.slice(0, 10);
  return entry;
}

async function main() {
  await mkdir(CACHE, { recursive: true });
  await mkdir(dirname(DATA), { recursive: true });

  // First type in TYPES order wins; within a type, the first keyword that finds the package is its category.
  const found = new Map();
  const keywordLog = [];
  for (const [type, keywords] of TYPES) {
    for (const keyword of keywords) {
      const { objects, total, hitLimit } = await searchKeyword(keyword);
      keywordLog.push(`${keyword} (${type}): total ${total}, fetched ${objects.length}${hitLimit ? ', HIT LIMIT' : ''}`);
      for (const obj of objects) {
        const name = obj.package?.name;
        if (!name || found.has(name)) continue;
        found.set(name, { type, category: keyword, obj });
      }
    }
  }

  const unscoped = [];
  const scoped = [];
  for (const [name, hit] of found) {
    if (!name.startsWith('@')) unscoped.push(name);
    else if ((hit.obj.downloads?.monthly ?? 0) >= SCOPED_MIN_SEARCH_MONTHLY) scoped.push(name);
  }
  const scopedTotal = [...found.keys()].filter((n) => n.startsWith('@')).length;

  const downloadsCache = (await readJsonFile('downloads.json')) ?? {};
  const saveDownloads = () => writeFile(join(CACHE, 'downloads.json'), JSON.stringify(downloadsCache));
  await fetchDownloads(unscoped, scoped, downloadsCache, saveDownloads);

  const lines = [];
  for (const [name, hit] of found) {
    lines.push(JSON.stringify(buildEntry(name, hit.type, hit.category, hit.obj, downloadsCache)));
  }
  await writeFile(DATA, lines.join('\n') + (lines.length ? '\n' : ''));

  const byType = {};
  for (const [, hit] of found) byType[hit.type] = (byType[hit.type] ?? 0) + 1;
  console.log(`keywords:\n  ${keywordLog.join('\n  ')}`);
  console.log(`entries by type: ${JSON.stringify(byType)}`);
  console.log(`scoped packages: ${scopedTotal}, looked up individually: ${scoped.length}`);
  console.log(`download calls: ${stats.bulkCalls} bulk, ${stats.singleCalls} single`);
  for (const note of notes) console.log(`note: ${note}`);
  console.error(`npm: ${lines.length} entries, ${stats.pages} pages, ${stats.errors} errors`);
}

main().catch((err) => {
  console.error(`npm: fatal ${err?.message ?? err}`);
  process.exitCode = 0;
});
