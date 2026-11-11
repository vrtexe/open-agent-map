// Reader for skills.sh: skill pages from the sitemap, install counts from the search API.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = 'skills-sh';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, 'cache', ID);
const OUT = path.join(ROOT, 'data', `${ID}.jsonl`);
const BASE = 'https://www.skills.sh';
const PAUSE_MS = 300;
const FRESH_MS = 24 * 3600 * 1000;
const MAX_RETRY_WAIT_S = 120;

// Search returns at most 100 hits per query, so install counts come from many broad terms.
const SEARCH_TERMS = `agent agents claude skill skills plugin mcp prompt workflow orchestration memory
test testing review debug refactor lint format code coding cli terminal git github gitlab
docs documentation writing research spec planning design frontend ui css tailwind accessibility
react vue svelte angular nextjs node typescript javascript python go golang rust java kotlin swift
android ios mobile api rest graphql database sql postgres redis mongodb data analytics sheets excel
docker kubernetes deploy devops aws azure google cloud vercel terraform security auth payments stripe
browser playwright chrome automation pdf docx pptx image video audio slack notion linear jira
figma seo marketing email calendar translation product monitoring logging performance`.split(/\s+/);

let pages = 0;
let errors = 0;
let lastRequest = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(url) {
  for (let attempt = 0; attempt <= 2; attempt++) {
    const wait = PAUSE_MS - (Date.now() - lastRequest);
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'ai-agent-tooling-library/skills-sh-reader' } });
      if (res.ok) return await res.text();
      const retryAfter = Number(res.headers.get('retry-after'));
      if (res.status === 429 || retryAfter > 0) {
        const seconds = Math.min(retryAfter > 0 ? retryAfter : 10, MAX_RETRY_WAIT_S);
        await sleep(seconds * 1000);
        continue;
      }
      if (res.status === 404) return null;
    } catch {
      // network error: fall through to the pause and retry
    }
    if (attempt < 2) await sleep(2000);
  }
  errors++;
  return null;
}

async function cached(file, url) {
  const p = path.join(CACHE, file);
  try {
    if (Date.now() - fs.statSync(p).mtimeMs < FRESH_MS) return fs.readFileSync(p, 'utf8');
  } catch {
    // not cached yet
  }
  const text = await get(url);
  if (text !== null) fs.writeFileSync(p, text);
  return text;
}

function decode(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function locs(xml) {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => decode(m[1].trim()));
}

async function listSkillUrls() {
  const index = await cached('sitemap-index.xml', `${BASE}/sitemap.xml`);
  if (index === null) return [];
  pages++;
  const shards = locs(index).filter((u) => /\/sitemap-skills-\d+\.xml$/.test(u));
  const urls = [];
  for (const shard of shards) {
    const name = shard.split('/').pop();
    const xml = await cached(name, shard);
    if (xml === null) continue;
    pages++;
    for (const loc of locs(xml)) {
      const parts = new URL(loc).pathname.split('/').filter(Boolean);
      if (parts.length === 3) urls.push({ owner: parts[0], repo: parts[1], slug: parts[2], url: loc });
    }
  }
  return urls;
}

async function harvestInstalls(installs, found) {
  for (const term of SEARCH_TERMS) {
    const text = await cached(`search-${term}.json`, `${BASE}/api/search?q=${encodeURIComponent(term)}`);
    if (text === null) continue;
    pages++;
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      errors++;
      continue;
    }
    for (const s of json.skills ?? []) {
      if (!s.id) continue;
      const key = s.id.toLowerCase();
      if (typeof s.installs === 'number') installs.set(key, s.installs);
      const parts = s.id.split('/');
      if (parts.length === 3) found.set(key, { owner: parts[0], repo: parts[1], slug: parts[2], url: `${BASE}/${s.id}` });
    }
  }
}

const skills = await listSkillUrls();
const installs = new Map();
const found = new Map();
await harvestInstalls(installs, found);

const seen = new Set();
const entries = [];
for (const s of [...skills, ...found.values()]) {
  const key = s.url.toLowerCase();
  if (seen.has(key)) continue;
  seen.add(key);
  const repo = `${s.owner}/${s.repo}`.toLowerCase();
  const entry = {
    name: s.slug,
    url: s.url,
    repo,
    type: 'skill',
    category: 'skills.sh',
    source: ID,
  };
  const count = installs.get(`${s.owner}/${s.repo}/${s.slug}`.toLowerCase());
  if (count !== undefined) entry.installs = count;
  entries.push(entry);
}

entries.sort((a, b) => (b.installs ?? -1) - (a.installs ?? -1) || a.name.localeCompare(b.name));
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
console.error(`${ID}: ${entries.length} entries, ${pages} pages, ${errors} errors`);
