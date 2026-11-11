// Reader for the Smithery MCP registry (public JSON, paged).
// Output: data/smithery.jsonl, one entry per server. Raw pages cached in cache/smithery/.
import fs from 'node:fs';
import path from 'node:path';

const ID = 'smithery';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CACHE_DIR = path.join(ROOT, 'cache', ID);
const OUT = path.join(ROOT, 'data', `${ID}.jsonl`);
const BASE = 'https://registry.smithery.ai/servers?pageSize=100&page=';
const PAUSE_MS = 300;
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let errors = 0;
let pages = 0;

// Fetch one page; returns parsed JSON or null. Retries twice, honours 429 and retry-after.
async function fetchPage(page) {
  const cacheFile = path.join(CACHE_DIR, `page-${page}.json`);
  if (fs.existsSync(cacheFile) && Date.now() - fs.statSync(cacheFile).mtimeMs < CACHE_MAX_AGE_MS) {
    try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* refetch */ }
  }
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const res = await fetch(BASE + page, { headers: { accept: 'application/json' } });
      if (res.status === 429 || res.headers.get('retry-after')) {
        const ra = Number(res.headers.get('retry-after'));
        const wait = res.status === 429 || Number.isFinite(ra) ? (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5000) : 0;
        await res.text();
        if (attempt < 2) { await sleep(wait || 1000); continue; }
        errors++; return null;
      }
      if (!res.ok) {
        await res.text();
        if (attempt < 2) { await sleep(1000 * (attempt + 1)); continue; }
        errors++; return null;
      }
      const text = await res.text();
      const json = JSON.parse(text);
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(cacheFile, text);
      return json;
    } catch (e) {
      if (attempt < 2) { await sleep(1000 * (attempt + 1)); continue; }
      errors++;
      return null;
    }
  }
  return null;
}

const GH_RESERVED = new Set(['orgs', 'marketplace', 'topics', 'sponsors', 'apps', 'features', 'settings', 'login',
  'collections', 'search', 'explore', 'about', 'pricing', 'enterprise', 'site', 'issues', 'pulls', 'users', 'notifications']);

// First GitHub repository URL found in any string field of the record.
function githubRepo(rec) {
  const re = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i;
  for (const v of Object.values(rec)) {
    if (typeof v !== 'string') continue;
    const m = v.match(re);
    if (!m) continue;
    const owner = m[1].toLowerCase();
    const name = m[2].toLowerCase().replace(/\.git$/, '');
    if (GH_RESERVED.has(owner) || !name) continue;
    return `${owner}/${name}`;
  }
  return null;
}

// Plain text, no markdown, at most 300 characters.
function plain(text) {
  const s = String(text || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, 300).trim();
}

function toEntry(rec) {
  const qn = rec.qualifiedName;
  const repo = githubRepo(rec);
  const entry = {
    name: rec.displayName || qn,
    url: rec.homepage || `https://smithery.ai/server/${qn}`,
    type: 'mcp',
    category: 'Smithery',
    description: plain(rec.description),
    source: ID,
  };
  if (repo) entry.repo = repo;
  if (typeof rec.useCount === 'number') entry.uses = rec.useCount;
  const date = typeof rec.createdAt === 'string' ? rec.createdAt.slice(0, 10) : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) entry.updated = date;
  return entry;
}

const byName = new Map();
let total = 0;
let page = 1;
let totalPages = Infinity;
while (page <= totalPages) {
  const json = await fetchPage(page);
  if (!json) break;
  const servers = Array.isArray(json.servers) ? json.servers : [];
  if (json.pagination && Number.isFinite(json.pagination.totalPages)) totalPages = json.pagination.totalPages;
  if (servers.length === 0) break;
  pages++;
  total += servers.length;
  for (const rec of servers) {
    if (!rec || !rec.qualifiedName) continue;
    const entry = toEntry(rec);
    const prev = byName.get(rec.qualifiedName);
    // One line per project: keep the most recently created record if the source repeats one.
    if (!prev || (entry.updated || '') > (prev.updated || '')) byName.set(rec.qualifiedName, entry);
  }
  page++;
  await sleep(PAUSE_MS);
}

const entries = [...byName.values()];
fs.mkdirSync(path.dirname(OUT), { recursive: true });
const tmp = OUT + '.tmp';
fs.writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
fs.renameSync(tmp, OUT);

const withRepo = entries.filter((e) => e.repo).length;
console.error(`${ID}: ${entries.length} entries, ${pages} pages, ${errors} errors`);
console.error(`${ID}: ${total} records read, ${withRepo} with a GitHub repo, source totalPages=${totalPages === Infinity ? 'unknown' : totalPages}`);
process.exit(0);
