#!/usr/bin/env node
// Reader: every plugin listed in a public Claude Code marketplace (.claude-plugin/marketplace.json).
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ID = 'claude-marketplaces'
const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = path.join(LIB, 'cache', ID)
const OUT = path.join(LIB, 'data', `${ID}.jsonl`)
const FRESH_MS = 24 * 60 * 60 * 1000
const SEARCH_GAP_MS = 7000
const KNOWN = [
  'anthropics/claude-plugins-official', 'anthropics/claude-plugins-community', 'Agents365-ai/365-skills',
  'anthropics/skills', 'multica-ai/andrej-karpathy-skills', 'thedotmack/claude-mem', 'wshobson/agents',
  'ccplugins/awesome-claude-code-plugins',
]
// Code search returns at most 1000 hits per query, so each file-size band is searched on its own.
const SIZE_RANGES = ['size:<1000', 'size:1000..1999', 'size:2000..4999', 'size:5000..9999', 'size:>=10000']
const COMPONENT_KEYS = ['commands', 'agents', 'hooks', 'mcpServers', 'lspServers', 'outputStyles']

const stats = { pages: 0, errors: 0 }
const warn = (m) => process.stderr.write(`${ID}: ${m}\n`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fresh = (file) => {
  try { return Date.now() - fs.statSync(file).mtimeMs < FRESH_MS } catch { return false }
}
const str = (v) => (typeof v === 'string' ? v.trim() : '')

// One gh api call. Retries at most twice: 60 s on 403/429, 2 s otherwise. 404 and 422 are final.
async function ghApi(args) {
  for (let attempt = 0; ; attempt++) {
    try {
      const text = execFileSync('gh', ['api', ...args], {
        encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      })
      return { text }
    } catch (e) {
      const msg = `${e.stderr ?? ''} ${e.message ?? ''}`.replace(/\s+/g, ' ').trim()
      const status = Number((/HTTP (\d{3})/.exec(msg) ?? [])[1]) || 0
      if (status === 404 || status === 422 || attempt >= 2) return { status, message: msg.slice(0, 200) }
      await sleep(status === 403 || status === 429 ? 60000 : 2000)
    }
  }
}

async function searchRepos() {
  const repos = new Map() // lower-case owner/name -> as returned by search
  let last = 0
  for (const range of SIZE_RANGES) {
    for (let page = 1; page <= 10; page++) {
      const file = path.join(CACHE, `search_${range.replace(/[^a-z0-9]+/gi, '_')}_p${page}.json`)
      let body
      if (fresh(file)) {
        body = fs.readFileSync(file, 'utf8')
      } else {
        const wait = last + SEARCH_GAP_MS - Date.now()
        if (wait > 0) await sleep(wait)
        last = Date.now()
        const r = await ghApi(['-X', 'GET', 'search/code',
          '-f', `q=filename:marketplace.json path:.claude-plugin ${range}`,
          '-f', 'per_page=100', '-f', `page=${page}`])
        if (r.text === undefined) {
          stats.errors++
          warn(`search ${range} page ${page} failed (${r.status}): ${r.message}`)
          break
        }
        body = r.text
        fs.writeFileSync(file, body)
      }
      let json
      try { json = JSON.parse(body) } catch { stats.errors++; warn(`search ${range} page ${page} does not parse`); break }
      stats.pages++
      if (page === 1 && json.total_count > 1000) warn(`search ${range}: ${json.total_count} hits, only 1000 reachable`)
      if (page === 1 && json.incomplete_results) warn(`search ${range}: incomplete_results=true`)
      const items = json.items ?? []
      for (const item of items) {
        const full = item.repository?.full_name
        if (item.path === '.claude-plugin/marketplace.json' && full && !repos.has(full.toLowerCase())) {
          repos.set(full.toLowerCase(), full)
        }
      }
      if (items.length < 100 || page === 10) break
    }
  }
  return repos
}

async function fetchMarketplace(full) {
  const base = path.join(CACHE, `${full.replace('/', '__').toLowerCase()}.marketplace`)
  const failFile = `${base}.failed`
  let text
  if (fresh(base + '.json')) {
    text = fs.readFileSync(base + '.json', 'utf8')
  } else if (fresh(failFile)) {
    stats.errors++
    return null
  } else {
    await sleep(200)
    const r = await ghApi([`repos/${full}/contents/.claude-plugin/marketplace.json`, '-H', 'Accept: application/vnd.github.raw'])
    if (r.text === undefined) {
      stats.errors++
      fs.writeFileSync(failFile, `${r.status} ${r.message}\n`)
      warn(`${full}: fetch failed (${r.status})`)
      return null
    }
    text = r.text
    fs.writeFileSync(base + '.json', text)
  }
  stats.pages++
  let doc
  try { doc = JSON.parse(text.replace(/^﻿/, '')) } catch { warn(`${full}: marketplace.json does not parse, skipped`); return null }
  if (!Array.isArray(doc?.plugins)) { warn(`${full}: no plugins array, skipped`); return null }
  return doc
}

const ghRepoOf = (u) => {
  const m = /github\.com[/:]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:[/#?]|$)/i.exec(String(u ?? '').trim())
  return m ? `${m[1]}/${m[2]}` : null
}

// Where a plugin's code lives: its own GitHub repo, a path in the marketplace repo, or homepage/other.
function resolve(p, mpFull) {
  const mpKey = mpFull.toLowerCase()
  const mpUrl = `https://github.com/${mpFull}`
  const src = p.source
  const fromGithub = (repo, subdir, ref) => ({
    url: `https://github.com/${repo}` + (subdir ? `/tree/${ref || 'HEAD'}/${subdir.replace(/^\.?\/+|\/+$/g, '')}` : ''),
    repo: repo.toLowerCase(),
  })
  if (typeof src === 'string' && !/^(https?:|git@)/.test(src)) {
    const rel = src.replace(/^\.?\/+/, '').replace(/\/+$/, '')
    return { url: rel ? `${mpUrl}/tree/HEAD/${rel}` : mpUrl, repo: mpKey }
  }
  if (src && typeof src === 'object' && src.source === 'github' && str(src.repo)) {
    return fromGithub(src.repo, src.path, src.ref)
  }
  const gitUrl = typeof src === 'string' ? src : str(src?.url)
  const gh = ghRepoOf(gitUrl)
  if (gh) return fromGithub(gh, src?.path, src?.ref)
  if (gitUrl) return { url: str(p.homepage) || gitUrl, repo: mpKey }
  if (src?.source === 'npm' && str(src.package)) {
    return { url: str(p.homepage) || `https://www.npmjs.com/package/${src.package}`, repo: mpKey }
  }
  return { url: str(p.homepage) || mpUrl, repo: mpKey }
}

// Skill-only bundles declare `skills` and none of the component keys.
const isSkillOnly = (p) => p.skills !== undefined && !COMPONENT_KEYS.some((k) => p[k] !== undefined)

function plain(s) {
  const t = String(s ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|`/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > 300 ? `${t.slice(0, 297)}...` : t
}

function cmpVersion(a, b) {
  if (!a && !b) return 0
  if (!a) return -1
  if (!b) return 1
  const pa = a.split(/[.+-]/), pb = b.split(/[.+-]/)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number(pa[i] ?? 0), y = Number(pb[i] ?? 0)
    if (Number.isFinite(x) && Number.isFinite(y) && x !== y) return x - y
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      const c = String(pa[i] ?? '').localeCompare(String(pb[i] ?? ''))
      if (c) return c
    }
  }
  return 0
}

function entriesFor(full, doc) {
  const mpKey = full.toLowerCase()
  const out = []
  for (const p of doc.plugins) {
    const name = str(p?.name)
    if (!name) continue
    const { url, repo } = resolve(p, full)
    const entry = {
      name, url, repo,
      type: isSkillOnly(p) ? 'skill' : 'plugin',
      category: str(p.category) || `marketplace ${mpKey}`,
      description: plain(p.description),
      source: ID,
    }
    const upd = [p.updated, p.updatedAt, p.lastUpdated].find((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v))
    if (upd) entry.updated = upd.slice(0, 10)
    out.push({ entry, version: str(p.version) })
  }
  return out
}

async function main() {
  fs.mkdirSync(CACHE, { recursive: true })
  const found = await searchRepos()
  const candidates = new Map()
  for (const r of KNOWN) candidates.set(r.toLowerCase(), r)
  for (const [k, v] of found) if (!candidates.has(k)) candidates.set(k, v)

  const marketplaces = []
  for (const full of candidates.values()) {
    const doc = await fetchMarketplace(full)
    if (doc) marketplaces.push({ full, doc })
  }

  const seen = new Map() // name + url -> { entry, version }
  for (const { full, doc } of marketplaces) {
    for (const item of entriesFor(full, doc)) {
      const key = `${item.entry.name}\u0000${item.entry.url}`
      const prev = seen.get(key)
      if (!prev || cmpVersion(item.version, prev.version) > 0) seen.set(key, item)
    }
  }
  const rows = [...seen.values()].map((v) => v.entry)

  const tmp = `${OUT}.tmp`
  fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''))
  fs.renameSync(tmp, OUT)
  warn(`candidates ${candidates.size}, marketplaces parsed ${marketplaces.length}`)
  process.stderr.write(`${ID}: ${rows.length} entries, ${stats.pages} pages, ${stats.errors} errors\n`)
}

try {
  await main()
} catch (e) {
  stats.errors++
  warn(`fatal: ${String(e?.message ?? e).slice(0, 300)}`)
  process.stderr.write(`${ID}: 0 entries, ${stats.pages} pages, ${stats.errors} errors\n`)
}
process.exit(0)
