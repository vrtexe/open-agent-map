#!/usr/bin/env node
// Builds OpenAgentMap: parses the source lists and the reader output in data/, checks every GitHub repository in bulk,
// classifies entries by taxonomy.json, and writes the site data to ../docs/data plus ../docs/index.html.
//
//     node library.mjs --complete            # run from build/; uses cache/ for data younger than a day
//     NO_FETCH=1 node library.mjs --complete # only cached GitHub data, no API calls
//     node library.mjs --complete --fresh    # refetch everything
//
// Sources live in sources.json, readers in readers/ (see readers/CONTRACT.md), layer and tag rules in taxonomy.json.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const DIR = path.dirname(new URL(import.meta.url).pathname)
const CACHE = path.join(DIR, 'cache')
const HOME = os.homedir()
const FRESH = process.argv.includes('--fresh')
// --complete adds the reader output in data/ and writes library-complete.*; without it the curated library.* is written.
const COMPLETE = process.argv.includes('--complete')
// NO_FETCH=1 uses only cached GitHub data.
const DAY = 24 * 3600 * 1000
const STALE_BEFORE = '2026-05-01'
fs.mkdirSync(CACHE, { recursive: true })

const listDirSafe = (dir) => { try { return fs.readdirSync(dir) } catch { return [] } }
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'] })

function cached(name, fn) {
  const file = path.join(CACHE, name)
  if (!FRESH && fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < DAY) return fs.readFileSync(file, 'utf8')
  const value = fn()
  fs.writeFileSync(file, value)
  return value
}

// ---- sources -------------------------------------------------------------

// LIBRARY_SOURCES and MCP_PAGES reproduce an earlier build (sources.v1.json with 200 pages is the 2026-11-10 library).
const sources = JSON.parse(fs.readFileSync(path.join(DIR, process.env.LIBRARY_SOURCES || 'sources.json'), 'utf8'))

function readme(source) {
  return cached(source.repo.replace('/', '__') + '.md', () => {
    try {
      return gh(['api', `repos/${source.repo}/readme`, '-H', 'Accept: application/vnd.github.raw'])
    } catch (error) {
      console.error(`skip ${source.repo}: ${String(error.stderr || error).trim().split('\n')[0]}`)
      return ''
    }
  })
}

const TYPE_RULES = [
  ['mcp', /\bmcp\b|model context protocol|mcp server/i],
  ['skill', /\bskills?\b|skill\.md/i],
  ['plugin', /plugins?|extensions?|hooks?|marketplace/i],
  ['orchestrator', /orchestrat|multiplex|session manag|parallel|fleet|swarm|multi-agent|team/i],
  ['framework', /framework|sdk|librar|runtime|toolkit/i],
  ['agent', /agent|cli|harness|terminal|coding|assistant|ide/i],
]

function classify(heading, fallback) {
  for (const [type, re] of TYPE_RULES) if (re.test(heading)) return type
  return fallback
}

const SKIP_HEADING = /contents|contributing|license|related|star history|footnotes|acknowledg|sponsors|how to|^about/i
const SKIP_HOST = /shields\.io|star-history|img\.|badge|youtube\.com|twitter\.com|x\.com\/|discord|linkedin|reddit|wikipedia/i

function parse(source, text) {
  const entries = []
  let heading = ''
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const h = line.match(/^#{2,4}\s+(.*)/)
    if (h) {
      heading = h[1].replace(/[*_`[\]]|<[^>]+>|\(.*?\)/g, '').replace(/[^\p{L}\p{N}\s&/+.-]/gu, '').trim()
      continue
    }
    if (!heading || SKIP_HEADING.test(heading)) continue
    if (!/^([-*+]|\d+\.|\|)/.test(line)) continue
    const link = line.match(/\[([^\]]{1,120})\]\((https?:\/\/[^)\s]+)\)/)
    if (!link || SKIP_HOST.test(link[2])) continue
    const name = link[1].replace(/[*_`]/g, '').replace(/!\[.*$/, '').trim()
    if (!name || /^(link|here|repo|github|website|docs?)$/i.test(name)) continue
    let description = line.slice(line.indexOf(link[0]) + link[0].length)
    description = description.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '')
    description = clean(description.replace(/\s*\|\s*/g, ' · '))
    entries.push({ name, url: link[2].replace(/[#?].*$/, '').replace(/\/$/, ''), description, heading, type: classify(heading, source.type), source: source.repo })
  }
  return entries
}

// clean drops leftover markdown emphasis, badge emoji and separators from the start and end of a description.
function clean(text) {
  return text.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').replace(/^[^\p{L}\p{N}("'`]+/u, '').replace(/[\s·|]+$/, '').trim()
}

function repoOf(url) {
  const m = url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/#?]+)/i)
  if (!m || ['topics', 'orgs', 'sponsors', 'features', 'marketplace', 'apps', 'settings'].includes(m[1].toLowerCase())) return null
  return `${m[1]}/${m[2].replace(/\.git$/, '')}`.toLowerCase()
}

// ---- merge ---------------------------------------------------------------

const fetchText = (url) => execFileSync('curl', ['-sfL', '--max-time', '60', url], { encoding: 'utf8', maxBuffer: 256 << 20 })
const fetchJson = (name, url) => JSON.parse(cached(name, () => fetchText(url)))
const item = (source, name, url, description, heading, type) => ({ name, url: url.replace(/\.git$/, '').replace(/\/$/, ''), description: clean(description || ''), heading, type, source: source.repo })

// Each kind of source becomes the same list of entries.
const READERS = {
  'github-readme': (source) => parse(source, readme(source)),
  'marketplace-json': (source) => fetchJson(source.repo.replace(/\W+/g, '_') + '.json', source.listing).plugins.map((p) => {
    const src = p.source
    const url = typeof src === 'object' ? (src.path ? `${src.url.replace(/\.git$/, '')}/tree/${src.ref || 'HEAD'}/${src.path}` : src.url || src.repo) : p.homepage || `https://github.com/${source.repo}`
    return item(source, p.name, url || `https://github.com/${source.repo}`, p.description, p.category || 'plugins', 'plugin')
  }),
  'acp-registry': (source) => fetchJson('acp-registry.json', source.listing).agents.map((a) => item(source, a.name, a.repository || a.website, a.description, 'ACP agents', 'agent')),
  'mcp-registry': (source) => {
    const all = []
    let cursor = ''
    for (let page = 0; page < Number(process.env.MCP_PAGES || 2000); page++) {
      const data = fetchJson(`mcp-registry-${page}.json`, `${source.listing}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      for (const { server, _meta } of data.servers || []) {
        if (_meta?.['io.modelcontextprotocol.registry/official']?.isLatest === false) continue
        all.push(item(source, server.title || server.name, server.repository?.url || server.websiteUrl || `https://registry.modelcontextprotocol.io/v0/servers?search=${encodeURIComponent(server.name)}`, server.description, 'MCP registry', 'mcp'))
      }
      cursor = data.metadata?.nextCursor
      if (!cursor) break
    }
    return all
  },
  'skill-tree': (source) => {
    const tree = JSON.parse(cached(source.repo.replace('/', '__') + '.tree.json', () => gh(['api', `repos/${source.repo}/git/trees/HEAD?recursive=1`])))
    return (tree.tree || []).filter((t) => /(^|\/)SKILL\.md$/i.test(t.path) || (source.agents && /\.md$/.test(t.path) && /(^|\/)(agents|categories)\//.test(t.path) && !/readme/i.test(t.path))).map((t) => {
      const dir = t.path.replace(/\/?SKILL\.md$/i, '')
      const name = (dir.split('/').pop() || source.repo.split('/')[1]).replace(/\.md$/, '')
      return item(source, name, `https://github.com/${source.repo}/blob/HEAD/${t.path}`, `${source.agents ? 'Subagent' : 'Skill'} in ${source.repo}: ${dir}`, source.repo, source.agents ? 'plugin' : 'skill')
    })
  },
  'yaml-dir': (source) => {
    const out = []
    for (const dir of source.dirs) {
      const files = JSON.parse(cached(`${source.repo.replace('/', '__')}.${dir}.json`, () => gh(['api', `repos/${source.repo}/contents/data/${dir}`])))
      for (const f of files) {
        const text = cached(`${source.repo.replace('/', '__')}.${dir}.${f.name}`, () => fetchText(f.download_url))
        const field = (k) => (text.match(new RegExp(`^${k}:\\s*(?:>-?\\s*\\n)?\\s*"?([^"\\n]+)`, 'm')) || [])[1]
        if (field('repo') || field('homepage')) out.push(item(source, field('name') || f.name.replace(/\.ya?ml$/, ''), field('repo') || field('homepage'), field('tagline') || field('description'), `OpenCode ${dir}`, dir === 'plugins' ? 'plugin' : dir === 'agents' ? 'orchestrator' : 'agent'))
      }
    }
    return out
  },
}

// Readers in readers/ write data/<id>.jsonl; each file becomes one discovered source.
for (const file of COMPLETE ? listDirSafe(path.join(DIR, 'data')).filter((n) => n.endsWith('.jsonl')) : []) {
  sources.push({ repo: file.replace(/\.jsonl$/, ''), kind: 'jsonl', file, discovered: true, covers: [] })
}
READERS.jsonl = (source) => fs.readFileSync(path.join(DIR, 'data', source.file), 'utf8').split('\n').filter(Boolean).flatMap((line) => {
  try {
    const e = JSON.parse(line)
    if (!e.name || !e.url || !e.type) return []
    // GitHub shorthand (owner/repo) becomes a URL; anything else that is not a URL is dropped.
    let url = String(e.url).trim()
    if (/^[\w.-]+\/[\w.-]+$/.test(url)) {
      url = `https://github.com/${url}`
      e.repo = url.slice(19).toLowerCase()
    }
    if (!/^https?:\/\/\S+$/.test(url)) return []
    return [{ ...item(source, String(e.name), url, e.description || '', e.category || source.repo, e.type), signals: { stars: e.stars, downloads: e.downloads, uses: e.uses, installs: e.installs, updated: e.updated }, repoHint: e.repo }]
  } catch {
    return []
  }
})

function mergeSignals(a = {}, b = {}) {
  const out = { ...a }
  for (const [k, v] of Object.entries(b || {})) if (v != null && (out[k] == null || (typeof v === 'number' ? v > out[k] : v > out[k]))) out[k] = v
  return out
}

const byKey = new Map()
for (const source of sources) {
  let found = []
  try {
    found = READERS[source.kind || 'github-readme'](source)
  } catch (error) {
    console.error(`skip ${source.repo}: ${String(error.message).split('\n')[0]}`)
  }
  source.parsed = found.length
  for (const entry of found) {
    // Lists whose license forbids reuse of their text (or that have none) contribute links and counts, not descriptions.
    if (source.linksOnly) entry.description = ''
    const repo = repoOf(entry.url) || (entry.repoHint && /^[\w.-]+\/[\w.-]+$/.test(entry.repoHint) ? entry.repoHint.toLowerCase() : null)
    // A skill inside a collection is keyed by the collection plus the skill's folder, however the catalog linked it.
    const sub = entry.url.match(/\/(?:blob|tree)\/[^/]+\/(.+)$/)
    const skillName = sub ? sub[1].replace(/\/?SKILL\.md$/i, '').split('/').pop() : entry.type === 'skill' && repo && repoOf(entry.url) !== repo ? entry.name.split('/').pop() : null
    const key = skillName ? `${repo}#${skillName.toLowerCase()}` : repo || entry.url.toLowerCase()
    entry.inside = Boolean(skillName) || (Boolean(repo) && repoOf(entry.url) === repo && /\/(blob|tree)\//.test(entry.url))
    const current = byKey.get(key)
    if (current) {
      if (!current.sources.includes(entry.source)) current.sources.push(entry.source)
      if (source.kind === 'skill-tree') current.name = entry.name
      if (entry.description.length > current.description.length) current.description = entry.description
      current.signals = mergeSignals(current.signals, entry.signals)
      if (!source.discovered) current.curated = true
      current.headings.add(entry.heading)
      continue
    }
    byKey.set(key, { ...entry, repo, curated: !source.discovered, sources: [entry.source], headings: new Set([entry.heading]) })
  }
}
const allEntries = [...byKey.values()]
for (const entry of allEntries) entry.headings = [...entry.headings]

// ---- GitHub metadata in bulk ----------------------------------------------

const repos = [...new Set(allEntries.map((e) => e.repo).filter(Boolean))]
const metaFile = path.join(CACHE, 'meta.json')
const meta = !FRESH && fs.existsSync(metaFile) && Date.now() - fs.statSync(metaFile).mtimeMs < DAY ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {}
// Entries cached before topics were fetched are fetched again once.
const missing = process.env.NO_FETCH ? [] : repos.filter((r) => !(r in meta) || (meta[r] && !('topics' in meta[r])))
for (let i = 0; i < missing.length; i += 80) {
  const batch = missing.slice(i, i + 80)
  const query = 'query{' + batch.map((r, k) => {
    const [owner, name] = r.split('/')
    return `r${k}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){nameWithOwner stargazerCount pushedAt isArchived isFork description licenseInfo{spdxId} primaryLanguage{name} repositoryTopics(first:20){nodes{topic{name}}}}`
  }).join(' ') + '}'
  let out = ''
  try {
    out = gh(['api', 'graphql', '-f', `query=${query}`])
  } catch (error) {
    out = error.stdout || ''
  }
  let data = {}
  try {
    data = JSON.parse(out).data || {}
  } catch {}
  batch.forEach((r, k) => {
    const d = data[`r${k}`]
    meta[r] = d ? { ...d, repositoryTopics: undefined, topics: (d.repositoryTopics?.nodes || []).map((n) => n.topic.name) } : null
  })
  if ((i / 80) % 10 === 0) fs.writeFileSync(metaFile, JSON.stringify(meta))
  process.stderr.write(`metadata ${Math.min(i + 80, missing.length)}/${missing.length}\r`)
}
if (!process.env.NO_FETCH) fs.writeFileSync(metaFile, JSON.stringify(meta))

// ---- one entry per renamed repository ---------------------------------------------------
// Catalogs often link a repository's old name; GitHub resolves old and new to one nameWithOwner. Entries whose URL is
// that repository's root merge into one, keeping every source and the strongest signals. Entries inside a repository
// (skills, plugin folders) and entries on other sites (a VS Code extension of the same repo) stay separate.
{
  const canon = new Map()
  for (const e of [...allEntries]) {
    const m = e.repo ? meta[e.repo] : undefined
    if (!m || e.inside || repoOf(e.url) !== e.repo) continue
    const key = m.nameWithOwner.toLowerCase()
    const first = canon.get(key)
    if (!first) { canon.set(key, e); continue }
    for (const src of e.sources) if (!first.sources.includes(src)) first.sources.push(src)
    if ((e.description || '').length > (first.description || '').length) first.description = e.description
    first.signals = mergeSignals(first.signals, e.signals)
    first.curated = first.curated || e.curated
    first.headings = [...new Set([...first.headings, ...e.headings])]
    allEntries.splice(allEntries.indexOf(e), 1)
  }
}

// ---- boundary ---------------------------------------------------------------
// Curated catalog entries always stay. Discovered entries stay when they show use (10+ stars, 500+ monthly
// downloads, 100+ Smithery uses or 500+ installs) and changed since BOUNDARY_SINCE.
const BOUNDARY_SINCE = '2026-05-11'
let dropped = 0
const entries = allEntries.filter((e) => {
  if (e.curated) return true
  const m = e.repo ? meta[e.repo] : undefined
  const s = e.signals || {}
  const stars = m?.stargazerCount ?? s.stars ?? 0
  const used = stars >= 10 || (s.downloads ?? 0) >= 500 || (s.uses ?? 0) >= 100 || (s.installs ?? 0) >= 500
  const updated = m?.pushedAt?.slice(0, 10) ?? s.updated ?? null
  // Not changing is no fault: only archived or vanished repositories drop out.
  const keep = used && m !== null && !m?.isArchived
  if (!keep) dropped++
  return keep
})
console.error(`boundary: kept ${entries.length} of ${allEntries.length}, dropped ${dropped}`)

const installed = []
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const installedNames = new Map()

// ---- relevance -----------------------------------------------------------------

const TAGS = {
  acp: /\bacp\b|agent client protocol/i,
  mcp: /\bmcp\b|model context protocol/i,
  orchestration: /orchestrat|multi-agent|swarm|fleet|parallel agents|workflow|dag\b/i,
  messaging: /message each other|agent-to-agent|\ba2a\b|mailbox|handoff|hand-off/i,
  review: /code review|reviewer|\breview\b|verifier|audit/i,
  'visual-qa': /browser|playwright|screenshot|visual|e2e/i,
  memory: /memory|context|rag\b|knowledge/i,
  quota: /quota|rate limit|router|failover|usage limit|cost/i,
  security: /security|sandbox|guard|scanner|secret/i,
  observability: /observab|telemetry|monitor|trace|replay|dashboard/i,
  harness: /claude code|opencode|hermes|codex|gemini cli/i,
}
const SLOT_TAGS = new Set(['acp', 'orchestration', 'messaging', 'review', 'visual-qa', 'quota', 'observability'])

const rows = entries.map((e) => {
  const m = e.repo ? meta[e.repo] : undefined
  const text = `${e.name} ${e.description} ${m?.description || ''}`
  const tags = Object.entries(TAGS).filter(([, re]) => re.test(text)).map(([t]) => t)
  const hit = installedNames.get(norm(e.name)) || (e.repo && installedNames.get(norm(e.repo.split('/')[1])))
  let status = 'link'
  if (e.repo) status = m === null ? 'missing' : m?.isArchived ? 'archived' : m ? 'active' : 'unchecked'
  return {
    // An entry inside a repository (a skill, a plugin folder) keeps the repository's stars apart from its own.
    name: e.name, url: e.url, repo: m?.nameWithOwner || e.repo, type: e.type, heading: e.headings[0], // A project's own GitHub description wins over a catalog's text about it.
    description: (!e.inside && repoOf(e.url) === e.repo && m?.description) || e.description || '',
    sources: e.sources, stars: e.inside ? null : m?.stargazerCount ?? null, repoStars: e.inside ? m?.stargazerCount ?? null : null, pushed: m?.pushedAt?.slice(0, 10) ?? null, license: m?.licenseInfo?.spdxId ?? null,
    language: m?.primaryLanguage?.name ?? null, status, slots: tags, relevant: tags.some((t) => SLOT_TAGS.has(t)) && status === 'active',
    installed: hit ? hit.where : null, origin: e.curated ? 'curated' : 'discovered',
    downloads: e.signals?.downloads ?? null, uses: e.signals?.uses ?? e.signals?.installs ?? null,
  }
})
// ---- taxonomy: layers, sublayers, harnesses, form and tags (rules in taxonomy.json) ----------------
const TAX = JSON.parse(fs.readFileSync(path.join(DIR, 'taxonomy.json'), 'utf8'))
const rx = (src) => new RegExp(src, 'i')
const SUBS = Object.fromEntries(Object.entries(TAX.sublayers).map(([layer, subs]) => [layer, Object.entries(subs).map(([id, src]) => [id, rx(src)])]))
const LAYER_RULES = TAX.layerRules.map((x) => [x.layer, rx(x.match)])
const HARNESS = Object.entries(TAX.harnesses).map(([id, src]) => [id, rx(src)])
const TAG_KEYWORDS = Object.entries(TAX.tags.keywords).map(([id, src]) => [id, rx(src)])
const STOP = new Set(TAX.tags.stop)
const normTag = (t) => {
  const k = t.toLowerCase().trim().replace(/\s+/g, '-')
  return TAX.tags.synonyms[k] || k
}
// Activity from OpenDigger (readers/openrank.mjs), when it has been fetched.
const openrankFile = path.join(CACHE, 'openrank.json')
const OPENRANK = fs.existsSync(openrankFile) ? JSON.parse(fs.readFileSync(openrankFile, 'utf8')) : {}
for (const row of rows) {
  const o = row.repo && !row.repoStars ? OPENRANK[row.repo.toLowerCase()] : null
  if (o && !o.none) { row.openrank = o.value; row.openrankTrend = o.trend }
}
// Package downloads found by repository (readers/pkg-lookup.mjs) fill what npm search missed; the larger number wins.
const pkgFile = path.join(CACHE, 'pkg.json')
const PKG = fs.existsSync(pkgFile) ? JSON.parse(fs.readFileSync(pkgFile, 'utf8')) : {}
for (const row of rows) {
  const p = row.repo && !row.repoStars ? PKG[row.repo.toLowerCase()] : null
  if (p?.downloads && p.downloads > (row.downloads ?? 0)) row.downloads = p.downloads
}
const byKeyRow = new Map(entries.map((e, i) => [e, rows[i]]))
for (const [e, row] of byKeyRow) {
  const m = e.repo ? meta[e.repo] : undefined
  // A skill or plugin inside a larger repository is classified by its own text, not by the repository's description and topics.
  const own = !row.repoStars
  const topics = (own && m?.topics || []).concat(e.sources.includes('gh-topics') ? e.headings.flatMap((h) => h.split(/,\s*/)) : [])
  const text = `${row.name} ${row.description} ${own && m?.description || ''} ${topics.join(' ')}`
  const mcp = e.type === 'mcp' || (e.type !== 'skill' && /\bmcp\b|mcp[- ]?server/i.test(`${row.name} ${e.repo || ''}`))
  const layers = new Set(LAYER_RULES.filter(([, re]) => re.test(text)).map(([l]) => l))
  if (/\b(claude code|codex|agent|ai) skills?\b/i.test(`${row.name} ${row.description}`)) layers.add('skills')
  // Without a harness rule, only entries from curated agent lists count as harnesses; discovered ones are tooling around agents.
  const fallback = e.type === 'agent' && !e.curated ? 'operating' : TAX.typeLayer[e.type] || 'operating'
  if (!layers.size || (mcp && !layers.has('infra'))) layers.add(fallback)
  if (e.type === 'skill') layers.add('skills')
  // Skills belong to Skills; MCP servers to Integrations, plus Operating only for agent memory or tooling.
  if (e.type === 'skill') { layers.clear(); layers.add('skills') }
  if (mcp) { for (const l of [...layers]) if (!['integrations', 'operating', 'infra'].includes(l)) layers.delete(l); layers.add('integrations') }
  if (layers.size > 2) { const keep = [...layers].slice(0, 2); layers.clear(); keep.forEach((l) => layers.add(l)) }
  const sub = []
  for (const layer of layers) for (const [id, re] of SUBS[layer] || []) if (re.test(`${text} ${e.headings.join(' ')}`)) sub.push(`${layer}/${id}`)
  const harnesses = new Set(HARNESS.filter(([, re]) => re.test(text)).map(([h]) => h))
  for (const src of e.sources) for (const h of TAX.sourceHarness[src] || []) harnesses.add(h)
  for (const head of e.headings) for (const h of TAX.categoryHarness[head] || []) harnesses.add(h)
  const cliish = /\bcli\b|terminal|command[- ]line|\btui\b/i.test(text)
  const form = e.headings.some((h) => /Gemini CLI extensions|Pi packages/.test(h)) || e.sources.includes('vscode') ? 'extension'
    : e.sources.includes('VoltAgent/awesome-claude-code-subagents') || /subagent/i.test(e.description) && e.type === 'plugin' ? 'subagent'
    : mcp ? 'mcp-server' : { skill: 'skill', plugin: 'plugin', framework: 'library' }[e.type] || (cliish ? 'cli' : 'app')
  const tags = new Set()
  for (const t of topics) {
    const n = normTag(t)
    if (n && !STOP.has(n) && n.length <= 40) tags.add(n)
  }
  for (const [id, re] of TAG_KEYWORDS) if (re.test(text)) tags.add(id)
  Object.assign(row, { layers: [...layers], sub, harnesses: [...harnesses], form, tags: [...tags].slice(0, TAX.tags.maxPerEntry) })
}
const tagCount = new Map()
for (const row of rows) for (const t of row.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1)
for (const row of rows) row.tags = row.tags.filter((t) => tagCount.get(t) >= TAX.tags.minCount)

rows.sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1) || (b.downloads ?? b.uses ?? -1) - (a.downloads ?? a.uses ?? -1) || a.name.localeCompare(b.name))

// ---- public site: docs/data/meta.json and docs/data/rows-NN.json, plus docs/index.html ----------------
// Rows are ordered by usefulness, then activity and stars, so the first chunk holds the most relevant tools and renders first.
// Repeated values are stored once in meta.dict and referenced by index; a GitHub repository root URL is rebuilt
// from the repository name.
const SITE = path.join(DIR, '..', 'docs')
const CHUNK = 10000
// ---- usefulness: one 0-100 score per entry, with the reason in words ------------------------------------
// Activity counts most, then use (downloads or installs), then how many curated lists include it, then stars.
// Each signal is log-scaled against the 99th percentile, so a few giants do not flatten everyone else.
// Stars far ahead of activity (20k+ stars, scored activity under 5, little use) cut the score, since that pattern fits
// bought stars or a one-off spike. Archived or vanished repositories score 0.
const curatedSources = new Set(sources.filter((src) => !src.discovered).map((src) => src.repo))
const p99 = (vals) => { const v = vals.filter((x) => x > 0).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length * 0.99)] : 1 }
const capAct = Math.log1p(p99(rows.map((r) => r.openrank || 0)))
const capUse = Math.log1p(p99(rows.map((r) => r.downloads ?? r.uses ?? 0)))
const capStar = Math.log1p(p99(rows.map((r) => r.stars ?? r.repoStars ?? 0)))
const short = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n)))
for (const r of rows) {
  r.listed = r.sources.filter((src) => curatedSources.has(src)).length
  if (r.status === 'archived' || r.status === 'missing') { r.score = 0; r.why = 'archived or gone'; continue }
  const use = r.downloads ?? r.uses ?? 0
  const stars = r.stars ?? (r.repoStars != null ? r.repoStars * 0.3 : 0)
  const part = {
    act: Math.min(1, Math.log1p(r.openrank || 0) / capAct),
    use: Math.min(1, Math.log1p(use) / capUse),
    lists: Math.min(r.listed, 4) / 4,
    stars: Math.min(1, Math.log1p(stars) / capStar),
  }
  let score = 0.4 * part.act + 0.25 * part.use + 0.2 * part.lists + 0.15 * part.stars
  // Real use (10k+ downloads or installs a month) clears the flag: some projects are developed in another repository.
  const hype = (r.stars ?? 0) >= 20000 && r.openrank != null && r.openrank < 5 && use < 10000
  if (hype) score *= 0.6
  r.score = Math.round(score * 100)
  const why = []
  if (r.openrank != null) why.push(`activity ${r.openrank >= 100 ? Math.round(r.openrank) : r.openrank}`)
  if (r.downloads != null) why.push(`${short(r.downloads)} downloads a month`)
  else if (r.uses != null) why.push(`${short(r.uses)} installs`)
  if (r.listed) why.push(`in ${r.listed} curated list${r.listed > 1 ? 's' : ''}`)
  if (r.stars != null && r.stars >= 1000) why.push(`${short(r.stars)} stars`)
  if (hype) why.push('stars far ahead of activity')
  r.why = why.join(', ')
}

const FIELDS = ['name', 'url', 'repo', 'description', 'layers', 'sub', 'harnesses', 'form', 'tags', 'stars', 'repoStars', 'downloads', 'uses', 'pushed', 'license', 'status', 'origin', 'openrank', 'score', 'why', 'listed']
const dict = { layers: [], sub: [], harnesses: [], form: [], tags: [], license: [], status: [], origin: [] }
const idx = {}
const code = (k, v) => {
  if (v == null || v === '') return null
  const m = (idx[k] ||= new Map())
  if (!m.has(v)) { m.set(v, dict[k].length); dict[k].push(v) }
  return m.get(v)
}
rows.sort((a, b) => b.score - a.score || (b.openrank ?? -1) - (a.openrank ?? -1) || (b.stars ?? b.repoStars ?? -1) - (a.stars ?? a.repoStars ?? -1) || a.name.localeCompare(b.name))
const packed = rows.map((r) => [
  r.name,
  r.repo && r.url.toLowerCase() === `https://github.com/${r.repo}`.toLowerCase() ? '' : r.url,
  r.repo || '',
  (r.description || '').slice(0, 400),
  r.layers.map((x) => code('layers', x)), r.sub.map((x) => code('sub', x)), r.harnesses.map((x) => code('harnesses', x)),
  code('form', r.form), r.tags.map((x) => code('tags', x)),
  r.stars ?? null, r.repoStars ?? null, r.downloads ?? null, r.uses ?? null, r.pushed || '',
  code('license', r.license), code('status', r.status), code('origin', r.origin), r.openrank ?? null, r.score, r.why, r.listed,
])
fs.mkdirSync(path.join(SITE, 'data'), { recursive: true })
for (const f of fs.readdirSync(path.join(SITE, 'data'))) if (/^rows-\d+\.json$/.test(f)) fs.rmSync(path.join(SITE, 'data', f))
const chunks = Math.ceil(packed.length / CHUNK)
for (let c = 0; c < chunks; c++) fs.writeFileSync(path.join(SITE, 'data', `rows-${String(c).padStart(2, '0')}.json`), JSON.stringify(packed.slice(c * CHUNK, (c + 1) * CHUNK)))
const metaOut = { built: new Date().toISOString(), layers: TAX.layers, fields: FIELDS, dict, total: packed.length, chunks, sources: sources.map(({ repo, kind, parsed, link, discovered }) => ({ repo, kind: kind || 'github-readme', parsed, link, discovered })) }
fs.writeFileSync(path.join(SITE, 'data', 'meta.json'), JSON.stringify(metaOut))
fs.copyFileSync(path.join(DIR, 'template.html'), path.join(SITE, 'index.html'))
const size = fs.readdirSync(path.join(SITE, 'data')).reduce((n, f) => n + fs.statSync(path.join(SITE, 'data', f)).size, 0)
console.error(`\n${rows.length} entries in ${chunks} chunks, ${(size / 1048576).toFixed(1)} MB in docs/data`)
