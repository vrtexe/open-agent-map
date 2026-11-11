// Homebrew formulae and casks about AI coding agents, plus ACP registry extensions.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = 'brew-acp';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'cache', ID);
const OUT = join(ROOT, 'data', `${ID}.jsonl`);
const DAY = 24 * 60 * 60 * 1000;

const SOURCES = {
  formula: ['formula.json', 'https://formulae.brew.sh/api/formula.json'],
  cask: ['cask.json', 'https://formulae.brew.sh/api/cask.json'],
  formulaInstalls: ['formula-installs-30d.json', 'https://formulae.brew.sh/api/analytics/install/30d.json'],
  caskInstalls: ['cask-installs-30d.json', 'https://formulae.brew.sh/api/analytics/cask-install/30d.json'],
  acp: ['acp-registry.json', 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'],
};

const MATCH = /coding agent|ai agent|\bllm\b.*\b(terminal|cli)\b|\b(terminal|cli)\b.*\bllm\b|\bcli agent\b|command-line agent|claude|\bmcp\b|model context protocol|codex|gemini cli|opencode|\baider\b|agent client protocol/i;

// Hand-checked keyword matches that are not agent tooling.
const DROP = new Map([
  ['llamastash', 'local LLM orchestrator, not agent tooling'],
  ['whodb-cli', 'database CLI; MCP is a side feature'],
  ['toktop', 'LLM usage monitor that names no agent'],
  ['chatall', 'multi-chatbot chat client'],
  ['openwhispr', 'voice dictation app'],
  ['arcbox', 'container and VM runtime; agent sandboxes are one use'],
]);

const stats = { pages: 0, errors: 0 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function load([file, url]) {
  mkdirSync(CACHE, { recursive: true });
  const path = join(CACHE, file);
  if (existsSync(path) && Date.now() - statSync(path).mtimeMs < DAY) {
    stats.pages++;
    return JSON.parse(readFileSync(path, 'utf8'));
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url);
      const retryAfter = res.headers.get('retry-after');
      if (res.status === 429 || retryAfter) {
        await sleep((Number(retryAfter) || 5) * 1000);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const data = JSON.parse(text);
      writeFileSync(path, text);
      stats.pages++;
      return data;
    } catch (err) {
      if (attempt < 2) await sleep(2000 * (attempt + 1));
    }
  }
  stats.errors++;
  return null;
}

function githubRepo(...urls) {
  for (const u of urls) {
    if (!u) continue;
    let parts;
    try {
      const url = new URL(u);
      if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') continue;
      parts = url.pathname.split('/').filter(Boolean);
    } catch {
      continue;
    }
    if (parts.length >= 2) return `${parts[0]}/${parts[1].replace(/\.git$/, '')}`.toLowerCase();
  }
  return undefined;
}

const clean = (text = '') => text.replace(/[`*]/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
const count = (text) => Number(String(text).replace(/,/g, ''));

function brewEntry({ name, homepage, sourceUrl, desc, downloads }) {
  const url = homepage || sourceUrl;
  if (!url) return null;
  const repo = githubRepo(homepage, sourceUrl);
  const mcp = /mcp/i.test(name) || /\bMCP\b|Model Context Protocol/.test(desc ?? '');
  return {
    name,
    url,
    ...(repo && { repo }),
    type: mcp ? 'mcp' : 'agent',
    category: 'Homebrew',
    description: clean(desc),
    source: ID,
    ...(Number.isFinite(downloads) && { downloads }),
  };
}

async function main() {
  const formulae = await load(SOURCES.formula);
  const casks = await load(SOURCES.cask);
  const formulaInstalls = await load(SOURCES.formulaInstalls);
  const caskInstalls = await load(SOURCES.caskInstalls);
  const acp = await load(SOURCES.acp);

  const installs = (doc, key) => new Map((doc?.items ?? []).map((i) => [i[key], count(i.count)]));
  const formulaCounts = installs(formulaInstalls, 'formula');
  const caskCounts = installs(caskInstalls, 'cask');
  const caskTokens = new Set((casks ?? []).map((c) => c.token));

  const entries = [];

  for (const f of formulae ?? []) {
    if (DROP.has(f.name) || !MATCH.test(`${f.name} ${f.desc ?? ''}`)) continue;
    entries.push(brewEntry({
      name: f.name,
      homepage: f.homepage,
      sourceUrl: f.urls?.stable?.url,
      desc: f.desc,
      downloads: formulaCounts.get(f.name),
    }));
  }

  for (const c of casks ?? []) {
    // Version variants such as claude-code@latest repeat their base cask.
    if (c.token.includes('@') && caskTokens.has(c.token.split('@')[0])) continue;
    if (DROP.has(c.token) || !MATCH.test(`${c.token} ${c.desc ?? ''}`)) continue;
    entries.push(brewEntry({
      name: c.token,
      homepage: c.homepage,
      sourceUrl: c.url,
      desc: c.desc,
      downloads: caskCounts.get(c.token),
    }));
  }

  for (const x of acp?.extensions ?? []) {
    const url = x.repository || x.website;
    if (!url) continue;
    const repo = githubRepo(x.repository, x.website);
    entries.push({
      name: x.name || x.id,
      url,
      ...(repo && { repo }),
      type: 'plugin',
      category: 'ACP registry extension',
      description: clean(x.description),
      source: ID,
    });
  }

  const lines = entries.filter(Boolean).map((e) => JSON.stringify(e));
  writeFileSync(OUT, lines.map((l) => `${l}\n`).join(''));
  console.error(`${ID}: ${lines.length} entries, ${stats.pages} pages, ${stats.errors} errors`);
}

await main();
