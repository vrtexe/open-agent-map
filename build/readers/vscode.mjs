// Reader: Visual Studio Code Marketplace extensions about AI agents, MCP and agent tooling.
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = 'vscode';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_DIR = join(ROOT, 'cache', ID);
const OUT = join(ROOT, 'data', `${ID}.jsonl`);
const API = 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery';
const SEARCHES = ['mcp server', 'model context protocol', 'claude code', 'coding agent', 'agent skills', 'opencode', 'agent client protocol'];
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const PAUSE_MS = 300;
const MAX_RETRIES = 2;
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const KEEP = /\bmcp\b|model context protocol|\bagents?\b|\bagentic\b|\bclaude\b|\bopencode\b|coding assistant|agent client protocol|agent skills?/i;
const NOT_TOOLING = /\b(color|colour|icon|file icon|product icon)?\s*themes?\b|language pack/i;
const MCP_TYPE = /\bmcp\b|model context protocol/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let errors = 0;
let pages = 0;

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

async function postPage(search, pageNumber) {
  const file = join(CACHE_DIR, `${slug(search)}-p${pageNumber}.json`);
  if (existsSync(file) && Date.now() - statSync(file).mtimeMs < CACHE_MAX_AGE_MS) {
    return JSON.parse(readFileSync(file, 'utf8'));
  }
  const body = {
    filters: [{
      criteria: [
        { filterType: 8, value: 'Microsoft.VisualStudio.Code' },
        { filterType: 10, value: search },
      ],
      pageNumber,
      pageSize: PAGE_SIZE,
      sortBy: 4,
      sortOrder: 0,
    }],
    flags: 914,
  };
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0 || pages > 0) await sleep(PAUSE_MS);
    try {
      const res = await fetch(API, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json;api-version=7.2-preview.1',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      if (res.status === 429 || res.status >= 500) {
        const wait = Number(res.headers.get('retry-after'));
        const ms = Number.isFinite(wait) && wait > 0 ? wait * 1000 : 5000 * (attempt + 1);
        if (attempt < MAX_RETRIES) { await sleep(ms); continue; }
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      mkdirSync(CACHE_DIR, { recursive: true });
      writeFileSync(file, JSON.stringify(json));
      return json;
    } catch (err) {
      if (attempt >= MAX_RETRIES) throw err;
    }
  }
  throw new Error('unreachable');
}

function repoOf(props) {
  for (const key of ['Microsoft.VisualStudio.Services.Links.Source', 'Microsoft.VisualStudio.Services.Links.GitHub', 'Microsoft.VisualStudio.Services.Links.Repository']) {
    const value = props.find((p) => p.key === key)?.value ?? '';
    const m = value.match(/github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
    if (m) return `${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase();
  }
  return null;
}

function toEntry(ext, search) {
  const version = ext.versions?.[0] ?? {};
  const name = ext.displayName ?? ext.extensionName;
  const short = (ext.shortDescription ?? '').replace(/\s+/g, ' ').trim();
  const text = `${name} ${ext.extensionName ?? ''} ${short}`;
  if (!KEEP.test(text) || (NOT_TOOLING.test(text) && !MCP_TYPE.test(text) && !/\bagents?\b/i.test(text))) return null;
  const publisher = ext.publisher?.publisherName;
  if (!publisher || !ext.extensionName) return null;
  const installs = ext.statistics?.find((s) => s.statisticName === 'install')?.value;
  const updated = (ext.lastUpdated ?? version.lastUpdated ?? '').slice(0, 10);
  const repo = repoOf(version.properties ?? []);
  const entry = {
    name,
    url: `https://marketplace.visualstudio.com/items?itemName=${publisher}.${ext.extensionName}`,
  };
  if (repo) entry.repo = repo;
  entry.type = MCP_TYPE.test(`${name} ${ext.extensionName} ${short}`) ? 'mcp' : 'plugin';
  entry.category = search;
  entry.description = short.length > 300 ? `${short.slice(0, 297)}...` : short;
  entry.source = ID;
  if (Number.isFinite(installs)) entry.installs = installs;
  if (/^\d{4}-\d{2}-\d{2}$/.test(updated)) entry.updated = updated;
  return entry;
}

const byUrl = new Map();
for (const search of SEARCHES) {
  for (let page = 1; page <= MAX_PAGES; page++) {
    let json;
    try {
      json = await postPage(search, page);
    } catch (err) {
      errors++;
      console.error(`${ID}: "${search}" page ${page} failed: ${err.message}`);
      break;
    }
    pages++;
    const extensions = json.results?.[0]?.extensions ?? [];
    for (const ext of extensions) {
      const entry = toEntry(ext, search);
      if (entry && !byUrl.has(entry.url)) byUrl.set(entry.url, entry);
    }
    if (extensions.length < PAGE_SIZE) break;
  }
}

mkdirSync(dirname(OUT), { recursive: true });
const entries = [...byUrl.values()];
writeFileSync(OUT, entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
console.error(`${ID}: ${entries.length} entries, ${pages} pages, ${errors} errors`);
process.exit(0);
