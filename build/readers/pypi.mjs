// Reader: PyPI packages that are MCP servers, agent frameworks, coding agents or agent skills.
// Source: ecosyste.ms keyword pages. The keyword endpoint ignores its ecosystem filter, so
// PyPI rows are picked client-side from the mixed-ecosystem pages.
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ID = 'pypi';
const ROOT = process.cwd();
const CACHE = join(ROOT, 'cache', ID);
const OUT = join(ROOT, 'data', `${ID}.jsonl`);
const API = 'https://packages.ecosyste.ms/api/v1/keywords';
const UA = 'ai-agent-tooling-library/1.0 (pypi reader)';
const PER_PAGE = 100;
const PAGE_CAP = 2200;          // per keyword
const REQUEST_CAP = 3900;       // whole run, contract cap is 4000
const PAUSE_MS = 300;
const CACHE_MS = 24 * 3600 * 1000;

// Smallest first, so niche keywords are complete before the large ones use up the cap.
const KEYWORDS = [
  'llm-agents', 'agent-framework', 'multi-agent', 'agent-client-protocol', 'claude-code',
  'coding-agent', 'ai-agents', 'modelcontextprotocol', 'mcp-server', 'model-context-protocol', 'mcp',
];
const MCP_KW = new Set(['mcp', 'mcp-server', 'modelcontextprotocol', 'model-context-protocol']);
const AGENT_KW = new Set(['coding-agent', 'claude-code', 'agent-client-protocol']);
const RELEVANT = /\bmcp\b|model[- ]context[- ]protocol|\bagents?\b|agentic|claude[- ]code|agent[- ]skills?|claude[- ]skills?/i;

let requests = 0, pages = 0, errors = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cachePath(kw, page) {
  return join(CACHE, `kw-${kw}-p${page}.json`);
}

function fresh(path) {
  return existsSync(path) && Date.now() - statSync(path).mtimeMs < CACHE_MS;
}

// Returns the parsed JSON for one keyword page, or null on failure or cap.
async function getPage(kw, page) {
  const path = cachePath(kw, page);
  if (fresh(path)) return JSON.parse(readFileSync(path, 'utf8'));
  if (requests >= REQUEST_CAP) return null;
  const url = `${API}/${encodeURIComponent(kw)}?ecosystem=pypi&per_page=${PER_PAGE}&page=${page}`;
  for (let attempt = 0; attempt <= 2; attempt++) {
    if (requests >= REQUEST_CAP) return null;
    requests++;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after')) * 1000 || 5000;
        await sleep(wait);
        continue;
      }
      const ra = Number(res.headers.get('retry-after'));
      if (ra > 0) await sleep(ra * 1000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.text();
      const data = JSON.parse(body);
      mkdirSync(CACHE, { recursive: true });
      writeFileSync(path, body);
      pages++;
      await sleep(PAUSE_MS);
      return data;
    } catch (err) {
      if (attempt === 2) { errors++; return null; }
      await sleep(2000 * (attempt + 1));
    }
  }
  return null;
}

const plain = (s) => (s || '').replace(/[`*_#>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
const day = (s) => (s ? String(s).slice(0, 10) : '');
const norm = (s) => s.toLowerCase().replace(/[-_.]+/g, '-');

function ghRepo(url) {
  const m = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/|$)/i.exec(url || '');
  return m ? { url: `https://github.com/${m[1]}/${m[2]}`, repo: `${m[1]}/${m[2]}`.toLowerCase() } : null;
}

function toEntry(p, kw) {
  const topics = (p.repo_metadata?.topics || []).map((t) => String(t).toLowerCase());
  const kws = new Set([...(p.keywords_array || []).map((k) => String(k).toLowerCase()), ...topics]);
  const text = `${p.name} ${p.description || ''}`;
  if (![...kws].some((k) => k === kw) && !RELEVANT.test(text)) return null;

  let type;
  if ([...kws].some((k) => MCP_KW.has(k)) || /\bmcp\b|model[- ]context[- ]protocol/i.test(text)) type = 'mcp';
  else if (/agent[- ]skills?|claude[- ]skills?/i.test(text)) type = 'skill';
  else if ([...kws].some((k) => AGENT_KW.has(k)) || /coding agent|claude code|agent client protocol/i.test(text)) type = 'agent';
  else type = 'framework';

  const gh = ghRepo(p.repository_url) || ghRepo(p.metadata?.documentation) || null;
  const updated = [day(p.latest_release_published_at), day(p.repo_metadata?.pushed_at)].sort().pop() || undefined;
  const entry = {
    name: p.name,
    url: gh ? gh.url : `https://pypi.org/project/${p.name}/`,
    ...(gh ? { repo: gh.repo } : {}),
    type,
    category: kw,
    description: plain(p.description),
    source: ID,
  };
  const stars = p.repo_metadata?.stargazers_count;
  if (gh && Number.isInteger(stars)) entry.stars = stars;
  if (p.downloads_period === 'last-month' && Number.isInteger(p.downloads)) entry.downloads = p.downloads;
  if (updated) entry.updated = updated;
  return entry;
}

async function main() {
  mkdirSync(CACHE, { recursive: true });
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  const seen = new Map();
  let rawRows = 0;

  for (const kw of KEYWORDS) {
    for (let page = 1; page <= PAGE_CAP; page++) {
      const data = await getPage(kw, page);
      if (!data) break;
      const rows = Array.isArray(data.packages) ? data.packages : [];
      if (rows.length === 0) break;
      for (const p of rows) {
        if (p.ecosystem !== 'pypi' || !p.name) continue;
        rawRows++;
        const key = norm(p.name);
        if (seen.has(key)) continue;
        const entry = toEntry(p, kw);
        if (entry) seen.set(key, entry);
      }
      if (requests >= REQUEST_CAP) break;
    }
    if (requests >= REQUEST_CAP) break;
  }

  const lines = [...seen.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => JSON.stringify(e));
  writeFileSync(OUT, lines.join('\n') + (lines.length ? '\n' : ''));
  process.stderr.write(`${ID}: ${lines.length} entries, ${pages} pages, ${errors} errors` +
    ` (requests ${requests}, pypi rows seen ${rawRows}${requests >= REQUEST_CAP ? ', request cap hit' : ''})\n`);
}

main().catch((err) => {
  process.stderr.write(`${ID}: failed ${err.message}\n`);
  process.exitCode = 0;
});
