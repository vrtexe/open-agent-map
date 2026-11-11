// Reader gh-topics: GitHub repository search by topic, through the authenticated gh CLI.
// Run from the library folder: node readers/gh-topics.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ID = 'gh-topics';
const ROOT = process.cwd();
const CACHE_DIR = join(ROOT, 'cache', ID);
const OUT = join(ROOT, 'data', `${ID}.jsonl`);

const PUSHED_SINCE = '2026-05-11';
const TODAY = '2026-11-11';
const FLOOR = '2008-01-01';
const PER_PAGE = 100;
const MAX_PAGES = 10;
const SEARCH_CAP = 1000;

const GAP_MS = 2500;
const RATE_WAIT_MS = 60_000;
const MAX_RATE_WAITS = 5;
const MAX_RETRIES = 2;
const RETRY_PAUSE_MS = 5000;
const CACHE_MS = 24 * 3600 * 1000;
const DAY_MS = 86400000;

// Types in the order they are assigned: the first type seen for a repo wins.
const TOPICS = [
  ['mcp', ['mcp-server', 'mcp', 'model-context-protocol', 'mcp-servers']],
  ['skill', ['agent-skills', 'claude-skills', 'claude-code-skills', 'skills-md']],
  ['plugin', ['claude-code-plugin', 'claude-code-plugins', 'opencode-plugin', 'gemini-cli-extension', 'codex-plugin', 'claude-code-hooks']],
  ['agent', ['coding-agent', 'cli-agent', 'ai-coding-agent', 'claude-code', 'opencode', 'codex-cli', 'agent-client-protocol', 'acp']],
  ['orchestrator', ['multi-agent-orchestration', 'agent-orchestration', 'agent-orchestrator']],
  ['framework', ['agent-framework', 'ai-agent-framework']],
].flatMap(([type, topics]) => topics.map((topic) => ({ topic, type })));

const stats = { calls: 0, pages: 0, errors: 0, splits: 0, capped: [], incomplete: 0 };
let lastCall = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const toTime = (s) => Date.parse(`${s}T00:00:00Z`);
const fmt = (t) => new Date(t).toISOString().slice(0, 10);
const addDays = (s, n) => fmt(toTime(s) + n * DAY_MS);
const spanDays = (a, b) => Math.round((toTime(b) - toTime(a)) / DAY_MS);

function parseHeaders(text) {
  const idx = text.indexOf('\r\n\r\n');
  if (!text.startsWith('HTTP/') || idx < 0) return { headers: {}, body: text };
  const headers = {};
  for (const line of text.slice(0, idx).split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { headers, body: text.slice(idx + 4) };
}

function statusOf(err) {
  const m = /HTTP\/[\d.]+ (\d{3})/.exec(err.stdout ?? '') || /HTTP (\d{3})/.exec(`${err.stderr ?? ''}${err.message ?? ''}`);
  return m ? Number(m[1]) : 0;
}

// One search request, served from cache when the file is under a day old.
async function search(q, page, file) {
  if (existsSync(file) && Date.now() - statSync(file).mtimeMs < CACHE_MS) {
    return JSON.parse(readFileSync(file, 'utf8'));
  }
  let rateWaits = 0;
  let retries = 0;
  for (;;) {
    const gap = GAP_MS - (Date.now() - lastCall);
    if (gap > 0) await sleep(gap);
    lastCall = Date.now();
    stats.calls++;
    try {
      const raw = execFileSync(
        'gh',
        ['api', '-i', '-X', 'GET', 'search/repositories', '-f', `q=${q}`, '-f', `per_page=${PER_PAGE}`, '-f', `page=${page}`],
        { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const { headers, body } = parseHeaders(raw);
      const data = JSON.parse(body);
      writeFileSync(file, body);
      if (headers['x-ratelimit-remaining'] === '0' && headers['x-ratelimit-reset']) {
        const until = Number(headers['x-ratelimit-reset']) * 1000 + 1000;
        await sleep(Math.max(0, until - Date.now()));
      }
      return data;
    } catch (err) {
      const status = statusOf(err);
      const { headers } = parseHeaders(err.stdout ?? '');
      if ((status === 403 || status === 429) && rateWaits < MAX_RATE_WAITS) {
        rateWaits++;
        const retryAfter = Number(headers['retry-after'] ?? 0);
        console.log(`rate limited (HTTP ${status}), waiting ${Math.max(60, retryAfter)}s`);
        await sleep(Math.max(RATE_WAIT_MS, retryAfter * 1000));
        continue;
      }
      if (status === 422 || status === 403 || status === 429 || retries >= MAX_RETRIES) {
        stats.errors++;
        console.log(`error: ${q} page ${page} HTTP ${status || '?'}`);
        return null;
      }
      retries++;
      await sleep(RETRY_PAUSE_MS);
    }
  }
}

async function fetchPage(topic, label, q, page) {
  const data = await search(q, page, join(CACHE_DIR, `${topic}__${label}__p${page}.json`));
  if (data) stats.pages++;
  return data;
}

// Collects every item of one query. Windows over the search cap are split in half by created date.
async function collect(topic, win, items) {
  const label = win.unbounded ? 'all' : `${win.a}_${win.b}`;
  const q = `topic:${topic} stars:>=10 pushed:>=${PUSHED_SINCE}`
    + (win.unbounded ? '' : ` created:${win.a}..${win.b}`);
  const first = await fetchPage(topic, label, q, 1);
  if (!first || first.total_count === 0) return;
  if (first.incomplete_results) stats.incomplete++;

  const total = first.total_count;
  if (total > SEARCH_CAP) {
    const span = win.unbounded ? spanDays(FLOOR, TODAY) : spanDays(win.a, win.b);
    if (span > 0) {
      stats.splits++;
      const a = win.unbounded ? FLOOR : win.a;
      const b = win.unbounded ? TODAY : win.b;
      const mid = addDays(a, Math.floor(span / 2));
      await collect(topic, { a, b: mid }, items);
      await collect(topic, { a: addDays(mid, 1), b }, items);
      return;
    }
    stats.capped.push(`${topic} ${label} total=${total}`);
  }

  items.push(...first.items);
  const pages = Math.min(MAX_PAGES, Math.ceil(Math.min(total, SEARCH_CAP) / PER_PAGE));
  for (let p = 2; p <= pages; p++) {
    const data = await fetchPage(topic, label, q, p);
    if (!data) break;
    items.push(...data.items);
    if (data.items.length < PER_PAGE) break;
  }
}

function describe(text) {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, 300);
  return clean || undefined;
}

async function main() {
  mkdirSync(CACHE_DIR, { recursive: true });
  mkdirSync(dirname(OUT), { recursive: true });

  const repos = new Map();
  for (const { topic, type } of TOPICS) {
    const items = [];
    await collect(topic, { a: FLOOR, b: TODAY, unbounded: true }, items);
    console.log(`${topic}: ${items.length} search rows`);
    for (const it of items) {
      const key = it.full_name.toLowerCase();
      if (repos.has(key)) {
        const entry = repos.get(key);
        if (!entry.topics.includes(topic)) entry.topics.push(topic);
      } else {
        repos.set(key, { type, topics: [topic], it });
      }
    }
  }

  const lines = [];
  for (const [key, { type, topics, it }] of repos) {
    const entry = {
      name: it.name,
      url: it.html_url,
      repo: key,
      type,
      category: topics.join(', '),
    };
    const description = describe(it.description);
    if (description) entry.description = description;
    entry.source = ID;
    entry.stars = it.stargazers_count;
    if (it.pushed_at) entry.updated = it.pushed_at.slice(0, 10);
    lines.push(JSON.stringify(entry));
  }
  writeFileSync(OUT, lines.map((l) => `${l}\n`).join(''));

  const byType = {};
  for (const l of lines) {
    const t = JSON.parse(l).type;
    byType[t] = (byType[t] ?? 0) + 1;
  }
  console.log(`entries by type: ${JSON.stringify(byType)}`);
  console.log(`search requests: ${stats.calls}, window splits: ${stats.splits}, incomplete results: ${stats.incomplete}`);
  if (stats.capped.length) console.log(`still over ${SEARCH_CAP} at one-day windows: ${stats.capped.join('; ')}`);
  console.error(`${ID}: ${lines.length} entries, ${stats.pages} pages, ${stats.errors} errors`);
}

main().catch((err) => {
  console.error(`${ID}: fatal ${err.message}`);
  process.exitCode = 0;
});
