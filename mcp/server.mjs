#!/usr/bin/env node
// OpenAgentMap MCP server: search, recommend, get, top and list_tags over the OpenAgentMap data, on stdio (JSON-RPC, one
// message per line). It loads docs/data/ from this checkout, or from OPEN_AGENT_MAP_DATA (a directory or an https base URL).
// When the OpenViking CLI `ov` is on PATH and viking://resources/open-agent-map exists, search and recommend also use its
// semantic matches; set OPEN_AGENT_MAP_OV=0 to turn that off.
//
//     claude mcp add open-agent-map -- node /path/to/open-agent-map/mcp/server.mjs
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const DATA = process.env.OPEN_AGENT_MAP_DATA || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs', 'data')
const OV = process.env.OPEN_AGENT_MAP_OV !== '0'
const run = promisify(execFile)

async function load(name) {
  if (/^https?:/.test(DATA)) return (await fetch(`${DATA}/${name}`)).json()
  return JSON.parse(fs.readFileSync(path.join(DATA, name), 'utf8'))
}

const meta = await load('meta.json')
const D = meta.dict
const chunks = await Promise.all(Array.from({ length: meta.chunks }, (_, c) => load(`rows-${String(c).padStart(2, '0')}.json`)))
const ROWS = []
for (const a of chunks.flat()) {
  const r = Object.fromEntries(meta.fields.map((k, i) => [k, a[i]]))
  for (const k of ['layers', 'sub', 'harnesses', 'tags']) r[k] = r[k].map((i) => D[k][i])
  for (const k of ['form', 'license', 'status', 'origin']) r[k] = r[k] == null ? null : D[k][r[k]]
  if (r.status === 'archived' || r.status === 'missing') continue
  r.url ||= `https://github.com/${r.repo}`
  r.use = Math.max(r.downloads ?? 0, r.uses ?? 0)
  r.lname = r.name.toLowerCase()
  r.lrepo = (r.repo || '').toLowerCase()
  r.ltext = ` ${(r.description || '').toLowerCase()} `
  r.ltags = ` ${r.tags.join(' ').replace(/-/g, ' ')} `
  r.lfacets = [...r.layers, ...r.sub, ...r.harnesses, r.form].join(' ')
  ROWS.push(r)
}
const BY_REPO = new Map(ROWS.filter((r) => r.repo).map((r) => [r.lrepo, r]))

const STOP = new Set('a an the for with that and or to of in on my which what tool tools works work using use i want need best good find me some is are can it its this'.split(' '))
const words = (q) => [...new Set(q.toLowerCase().split(/[^a-z0-9+#.-]+/).filter((w) => w.length > 1 && !STOP.has(w)))]
const wholeWord = (text, w) => new RegExp(`(^|[^a-z0-9])${w.replace(/[.+#-]/g, '\\$&')}([^a-z0-9]|$)`).test(text)

// Best match of one word: exact name, name prefix, whole word in the name, then repository, tags, facets, description.
function wordScore(r, w) {
  if (r.lname === w) return 100
  if (r.lname.startsWith(w)) return 60
  if (wholeWord(r.lname, w)) return 45
  if (r.lname.includes(w)) return 30
  if (r.lrepo.includes(w)) return 20
  if (r.ltags.includes(` ${w} `)) return 18
  if (r.lfacets.includes(w)) return 14
  if (wholeWord(r.ltext, w)) return 10
  if (r.ltext.includes(w)) return 4
  return 0
}

// MCP servers work with any MCP client and skills with any agent that reads SKILL.md, whatever agent their listing names.
const works = (r, h) => !h || r.harnesses.includes(h) || r.form === 'mcp-server' || r.form === 'skill'

function filter(a) {
  const tags = a.tags ? [].concat(a.tags).map((t) => t.toLowerCase()) : []
  return ROWS.filter((r) =>
    (!a.layer || r.layers.includes(a.layer)) &&
    (!a.sub || r.sub.includes(a.sub.includes('/') ? a.sub : `${a.layer}/${a.sub}`)) &&
    works(r, a.works_with) &&
    (!a.form || r.form === a.form) &&
    tags.every((t) => r.tags.includes(t)))
}

// Semantic matches from OpenViking: the sublayers of the best chunks and the repositories named in them.
async function semantic(query) {
  if (!OV) return { subs: new Set(), repos: new Set() }
  try {
    const { stdout } = await run('ov', ['find', query, '--uri', 'viking://resources/open-agent-map', '-n', '6', '-o', 'json'], { timeout: 20000 })
    const uris = JSON.parse(stdout.slice(stdout.indexOf('{'))).result.resources.map((r) => r.uri)
    const subs = new Set(uris.map((u) => (u.match(/open-agent-map\/([a-z]+)--([a-z0-9-]+)\//) || []).slice(1).join('/')).filter(Boolean))
    const texts = await Promise.all(uris.slice(0, 4).map((u) => run('ov', ['read', u], { timeout: 20000 }).then((o) => o.stdout, () => '')))
    const repos = new Set(texts.join('\n').match(/\(([\w.-]+\/[\w.-]+)\)/g)?.map((m) => m.slice(1, -1).toLowerCase()))
    return { subs, repos }
  } catch {
    return { subs: new Set(), repos: new Set() }
  }
}

async function search(a) {
  const q = (a.query || '').toLowerCase().trim()
  const ws = words(q)
  const sem = await semantic(a.query || '')
  const cand = []
  const df = ws.map(() => 0)
  for (const r of filter(a)) {
    const sc = ws.map((w) => wordScore(r, w))
    sc.forEach((v, i) => { if (v) df[i]++ })
    if (sc.some(Boolean) || sem.repos.has(r.lrepo)) cand.push({ r, sc })
  }
  // Rare words weigh more than common ones such as "mcp" or "server" (inverse document frequency).
  const idf = df.map((d) => Math.log((ROWS.length + 1) / (d + 1)))
  const total = idf.reduce((x, y) => x + y, 0) || 1
  const hits = []
  for (const { r, sc } of cand) {
    const cover = sc.reduce((x, v, i) => x + (v ? idf[i] : 0), 0) / total
    const named = sc.reduce((x, v, i) => x + (v >= 18 ? idf[i] : 0), 0) / total
    const inSem = sem.repos.has(r.lrepo)
    if (cover < (a.loose ? 0.3 : 0.6) && !inSem) continue
    // Order: exact full name, then how much of the query matched, then usefulness lifted by words found in the name,
    // repository or tags, by match quality and by semantic hits.
    const rel = Math.min(sc.reduce((x, y) => x + y, 0), 120) + (inSem ? 25 : 0) + (r.sub.some((x) => sem.subs.has(x)) ? 10 : 0)
    hits.push({ r, tier: r.lname === q ? 9 : Math.round(cover * 4), rank: r.score + 0.2 * rel + 60 * named })
  }
  return hits.sort((x, y) => y.tier - x.tier || y.rank - x.rank).map((h) => h.r)
}

const SORT = {
  useful: (a, b) => b.score - a.score || (b.openrank ?? 0) - (a.openrank ?? 0),
  activity: (a, b) => (b.openrank ?? -1) - (a.openrank ?? -1) || b.score - a.score,
  stars: (a, b) => (b.stars ?? b.repoStars ?? 0) - (a.stars ?? a.repoStars ?? 0),
  use: (a, b) => b.use - a.use,
  recent: (a, b) => (b.pushed || '').localeCompare(a.pushed || ''),
}

const n = (v) => (v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? Math.round(v / 1e3) + 'k' : String(v))
function line(r) {
  const facts = [
    `useful ${r.score}`,
    r.sub.join(', ') || r.layers.join(', '),
    r.form,
    r.harnesses.length && `works with ${r.harnesses.join(', ')}`,
    r.stars != null && `${n(r.stars)} stars`,
    r.repoStars != null && `in a repository with ${n(r.repoStars)} stars`,
    r.use && `${n(r.use)} ${r.downloads ? 'downloads' : 'installs'} a month`,
    r.pushed && `changed ${r.pushed}`,
  ].filter(Boolean).join('; ')
  return `- ${r.name}${r.repo ? ` (${r.repo})` : ''}: ${(r.description || '').replace(/\s+/g, ' ').slice(0, 200)} [${facts}] ${r.url}`
}
const list = (rows, limit = 10) => rows.length ? rows.slice(0, limit).map(line).join('\n') : 'No entries match. Loosen the filters or try other words; list_tags shows the valid values.'

function groupBySub(rows, per) {
  const groups = new Map()
  for (const r of rows) {
    const s = r.sub[0] || `${r.layers[0]}/general`
    if (!groups.has(s)) groups.set(s, [])
    if (groups.get(s).length < per) groups.get(s).push(r)
  }
  return groups
}

const FILTERS = {
  layer: { type: 'string', enum: D.layers, description: 'Layer, e.g. integrations for MCP servers' },
  sub: { type: 'string', description: 'Sublayer such as integrations/database (see list_tags)' },
  works_with: { type: 'string', enum: D.harnesses, description: 'Agent the tool must work with; MCP servers and skills count as compatible with every agent' },
  form: { type: 'string', enum: D.form },
  tags: { type: 'array', items: { type: 'string' }, description: 'All of these tags (see list_tags)' },
  limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
}
const TOOLS = [
  {
    name: 'search',
    description: 'Find AI agent tools (CLI agents, orchestrators, MCP servers, skills, plugins, frameworks, model infra) by words, ranked by match quality and usefulness. Usefulness weighs activity, monthly use, curated-list mentions and stars.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What the tool should do, e.g. "postgres", "browser automation", "code review"' }, ...FILTERS }, required: ['query'] },
    run: async (a) => list(await search(a), a.limit),
  },
  {
    name: 'recommend',
    description: 'Recommend tools for a task: the most useful matches, grouped by sublayer (up to 3 each), for a given agent.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'The task in plain words' }, works_with: FILTERS.works_with, layer: FILTERS.layer }, required: ['task'] },
    run: async (a) => {
      const rows = (await search({ ...a, query: a.task, loose: true })).slice(0, 60)
      const out = [...groupBySub(rows, 3)].slice(0, 6).map(([s, rs]) => `${s}\n${list(rs)}`)
      return out.join('\n\n') || list([])
    },
  },
  {
    name: 'get',
    description: 'Full record of one tool by GitHub repository (owner/name) or exact name.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'owner/name or tool name' } }, required: ['id'] },
    run: async (a) => {
      const id = a.id.toLowerCase().replace(/^https:\/\/github\.com\//, '')
      const r = BY_REPO.get(id) || ROWS.find((x) => x.lname === id)
      if (!r) return `No entry for "${a.id}". Use search to find it.`
      const { lname, lrepo, ltext, lfacets, ...rec } = r
      return JSON.stringify(rec, null, 1)
    },
  },
  {
    name: 'top',
    description: 'Top tools of a layer, sublayer, agent or form, sorted by usefulness (default), activity, stars, use or most recent change.',
    inputSchema: { type: 'object', properties: { ...FILTERS, sort: { type: 'string', enum: Object.keys(SORT), default: 'useful' } } },
    run: async (a) => list(filter(a).sort(SORT[a.sort || 'useful']), a.limit),
  },
  {
    name: 'list_tags',
    description: 'Valid filter values: layers, sublayers, agents, forms with counts, and the most common tags (optionally those starting with a prefix).',
    inputSchema: { type: 'object', properties: { prefix: { type: 'string' }, limit: { type: 'integer', default: 100 } } },
    run: async (a) => {
      const count = (k) => { const c = new Map(); for (const r of ROWS) for (const v of [].concat(r[k] ?? [])) c.set(v, (c.get(v) || 0) + 1); return [...c].sort((x, y) => y[1] - x[1]) }
      const fmt = (k) => count(k).map(([v, c]) => `${v} ${c}`).join(', ')
      const tags = count('tags').filter(([t]) => !a.prefix || t.startsWith(a.prefix.toLowerCase())).slice(0, a.limit || 100)
      return `layers: ${fmt('layers')}\nsublayers: ${fmt('sub')}\nworks_with: ${fmt('harnesses')}\nforms: ${fmt('form')}\ntags: ${tags.map(([v, c]) => `${v} ${c}`).join(', ')}`
    },
  },
]

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
readline.createInterface({ input: process.stdin }).on('line', async (raw) => {
  let msg
  try { msg = JSON.parse(raw) } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }) }
  const { id, method, params } = msg
  if (id === undefined) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'open-agent-map', version: meta.built.slice(0, 10) }, instructions: `OpenAgentMap indexes ${ROWS.length} AI agent tools. Use recommend for "what should I use for X", search for words, top for the best of a category, get for one record.` } })
  if (method === 'ping') return send({ id, result: {} })
  if (method === 'tools/list') return send({ id, result: { tools: TOOLS.map(({ run, ...t }) => t) } })
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params.name)
    if (!tool) return send({ id, error: { code: -32602, message: `Unknown tool ${params.name}` } })
    try {
      return send({ id, result: { content: [{ type: 'text', text: await tool.run(params.arguments || {}) }] } })
    } catch (e) {
      return send({ id, result: { content: [{ type: 'text', text: String(e.message || e) }], isError: true } })
    }
  }
  send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
})
