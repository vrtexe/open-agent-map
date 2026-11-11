// Reader skill-meta: name and description of every skill (SKILL.md) and subagent file in six collections.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ID = 'skill-meta'
const LIB = join(dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = join(LIB, 'cache', ID)
const OUT = join(LIB, 'data', `${ID}.jsonl`)
const DAY = 24 * 3600 * 1000
const PAUSE = 150

const SOURCES = [
  { owner: 'anthropics', repo: 'skills', type: 'skill', match: (p) => p.endsWith('SKILL.md') },
  { owner: 'obra', repo: 'superpowers', type: 'skill', match: (p) => p.endsWith('SKILL.md') },
  { owner: 'openai', repo: 'skills', type: 'skill', match: (p) => p.endsWith('SKILL.md') },
  { owner: 'vercel-labs', repo: 'agent-skills', type: 'skill', match: (p) => p.endsWith('SKILL.md') },
  { owner: 'wshobson', repo: 'agents', type: 'skill', match: (p) => p.endsWith('SKILL.md') },
  { owner: 'alirezarezvani', repo: 'claude-skills', type: 'skill', match: (p) => p.endsWith('SKILL.md') },
  {
    owner: 'VoltAgent', repo: 'awesome-claude-code-subagents', type: 'plugin',
    match: (p) => p.startsWith('categories/') && p.endsWith('.md') && !/^readme/i.test(basename(p)),
  },
]

const stats = { entries: 0, pages: 0, errors: 0, noDescription: 0, truncated: [], byType: {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Calls the authenticated gh CLI; retries at most twice, waiting longer on rate limits.
async function gh(args, label) {
  let lastErr
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      return execFileSync('gh', ['api', ...args], {
        encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      lastErr = e
      const text = `${e.stderr || ''} ${e.message || ''}`
      if (attempt === 2) break
      const limited = /HTTP 429|rate limit|secondary/i.test(text)
      await sleep(limited ? 60000 : 1000 * (attempt + 1))
    }
  }
  console.error(`skill-meta: ${label} failed: ${String(lastErr.message).split('\n')[0]}`)
  throw lastErr
}

function fresh(file) {
  return existsSync(file) && Date.now() - statSync(file).mtimeMs < DAY
}

async function loadTree(src) {
  const file = join(CACHE, `${src.owner}__${src.repo}.tree.json`)
  if (fresh(file)) return JSON.parse(readFileSync(file, 'utf8'))
  stats.pages++
  const text = await gh([`repos/${src.owner}/${src.repo}/git/trees/HEAD?recursive=1`], `${src.repo} tree`)
  writeFileSync(file, text)
  return JSON.parse(text)
}

// Returns the raw SKILL.md or subagent text, or null when the fetch failed and no cache exists.
async function loadFile(src, path) {
  const dir = join(CACHE, `${src.owner}__${src.repo}`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, path.replace(/\//g, '__'))
  if (fresh(file)) return readFileSync(file, 'utf8')
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  await sleep(PAUSE)
  try {
    const text = await gh([`repos/${src.owner}/${src.repo}/contents/${encoded}`, '-H', 'Accept: application/vnd.github.raw'], path)
    writeFileSync(file, text)
    return text
  } catch {
    stats.errors++
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  }
}

// Parses the frontmatter between the first two --- lines; returns {} when there is none.
export function frontmatter(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/)
  if (lines[0].trim() !== '---') return {}
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---')
  if (end < 0) return {}
  const fm = {}
  let key = null
  let buf = []
  const commit = () => { if (key) fm[key] = value(buf) }
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (m) {
      commit()
      key = m[1]
      buf = [m[2]]
    } else if (key) {
      buf.push(line)
    }
  }
  commit()
  return fm
}

function value(buf) {
  const first = buf[0].trim()
  const rest = buf.map((l) => l.trim()).filter(Boolean)
  if (/^[>|][+-]?\d*$/.test(first)) return buf.slice(1).map((l) => l.trim()).filter(Boolean).join(' ')
  const joined = rest.join(' ')
  const q = joined[0]
  if (q === '"' || q === "'") {
    const close = joined.lastIndexOf(q)
    const inner = close > 0 ? joined.slice(1, close) : joined.slice(1)
    return q === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'")
  }
  return joined
}

// Plain text, no markdown, at most 300 characters.
export function clean(text) {
  let s = (text || '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length > 300) s = s.slice(0, 297).replace(/\s+\S*$/, '') + '...'
  return s
}

function parentOf(path) {
  const p = dirname(path)
  return p === '.' ? '' : p
}

async function main() {
  mkdirSync(CACHE, { recursive: true })
  mkdirSync(dirname(OUT), { recursive: true })
  const out = []
  const seen = new Set()
  for (const src of SOURCES) {
    const repoKey = `${src.owner}/${src.repo}`
    const repoLower = repoKey.toLowerCase()
    const tree = await loadTree(src).catch(() => null)
    if (!tree) continue
    if (tree.truncated) stats.truncated.push(repoKey)
    const paths = tree.tree.filter((n) => n.type === 'blob' && src.match(n.path)).map((n) => n.path)
    let count = 0
    for (const path of paths) {
      const isSkill = src.type === 'skill'
      const folder = isSkill ? dirname(path) : path.replace(/\.md$/, '')
      const fallbackName = isSkill ? (folder === '.' ? src.repo : basename(folder)) : basename(path, '.md')
      const url = `https://github.com/${repoKey}/blob/HEAD/${path}`
      if (seen.has(url)) continue
      seen.add(url)
      const text = await loadFile(src, path)
      const fm = text ? frontmatter(text) : {}
      const name = (fm.name || '').trim() || fallbackName
      const description = clean(fm.description || '')
      if (!description) stats.noDescription++
      const category = parentOf(isSkill ? dirname(path) : path)
      out.push({ name, url, repo: repoLower, type: src.type, category, description, source: ID })
      stats.byType[src.type] = (stats.byType[src.type] || 0) + 1
      count++
    }
    console.log(`${repoKey}: ${count} files`)
  }
  stats.entries = out.length
  const tmp = `${OUT}.tmp`
  writeFileSync(tmp, out.map((e) => JSON.stringify(e)).join('\n') + '\n')
  renameSync(tmp, OUT)
  if (stats.truncated.length) console.log(`truncated trees: ${stats.truncated.join(', ')}`)
  console.log(`no frontmatter description: ${stats.noDescription}`)
  console.error(`${ID}: ${stats.entries} entries, ${stats.pages} pages, ${stats.errors} errors`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`${ID}: fatal ${e.message}`)
    console.error(`${ID}: 0 entries, 0 pages, 1 errors`)
  })
}
