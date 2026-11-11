#!/usr/bin/env node
// Asks the OpenAgentMap index in OpenViking a question and prints the best-matching tools, one per line.
// It runs `ov find`, reads the top chunks, and ranks the tool lines in them by how many query words they contain,
// then by activity, then by stars.
//
//     node ask.mjs "MCP server for Postgres that works with OpenCode" [-n 10] [--chunks 8]
import { execFileSync } from 'node:child_process'

const args = process.argv.slice(2)
const opt = (k, d) => { const i = args.indexOf(k); return i < 0 ? d : Number(args.splice(i, 2)[1]) }
const N = opt('-n', 10), CHUNKS = opt('--chunks', 8)
const query = args.join(' ').trim()
if (!query) { console.error('usage: node ask.mjs "<question>" [-n 10] [--chunks 8]'); process.exit(2) }

const ov = (...a) => execFileSync('ov', a, { encoding: 'utf8', maxBuffer: 64 << 20 })
const found = ov('find', query, '--uri', 'viking://resources/open-agent-map', '-n', String(CHUNKS), '-o', 'json')
const uris = JSON.parse(found.slice(found.indexOf('{'))).result.resources.map((r) => r.uri)

const STOP = new Set(['a', 'an', 'the', 'for', 'with', 'that', 'and', 'or', 'to', 'of', 'in', 'on', 'my', 'which', 'what', 'tool', 'tools', 'works', 'work'])
const words = query.toLowerCase().split(/[^a-z0-9+#.-]+/).filter((w) => w.length > 1 && !STOP.has(w))
const num = (s) => { if (!s) return 0; const n = parseFloat(s); return /M$/.test(s) ? n * 1e6 : /k$/.test(s) ? n * 1e3 : n }

const seen = new Map()
for (const uri of uris) {
  let text = ''
  try { text = ov('read', uri) } catch { continue }
  for (const line of text.split('\n')) {
    if (!line.startsWith('- **')) continue
    const m = line.match(/^- \*\*(.+?)\*\*/)
    if (!m) continue
    const name = m[1]
    const lower = line.toLowerCase()
    const hits = words.filter((w) => lower.includes(w)).length
    const activity = Number((line.match(/activity ([\d.]+)/) || [])[1] || 0)
    const stars = num((line.match(/([\d.]+[kM]?) stars/) || [])[1])
    const prev = seen.get(name)
    if (!prev || hits > prev.hits) seen.set(name, { line, hits, activity, stars })
  }
}

const ranked = [...seen.values()].sort((a, b) => b.hits - a.hits || b.activity - a.activity || b.stars - a.stars).slice(0, N)
if (!ranked.length) { console.log('No matching tools. Try other words, or check that viking://resources/open-agent-map exists.'); process.exit(0) }
for (const r of ranked) console.log(r.line.slice(2))
