#!/usr/bin/env node
// Writes the site data as Markdown for a context database such as OpenViking: one file per layer and sublayer under
// build/ov/, one line per entry, most active first. Reads docs/data/, so run it after library.mjs.
//
//     node ov-export.mjs [--limit N]     # N entries per file at most (default: all)
//     ov add-resource ov --to viking://resources/open-agent-map --processing-mode vectors_only --wait
import fs from 'node:fs'
import path from 'node:path'

const DIR = path.dirname(new URL(import.meta.url).pathname)
const DATA = path.join(DIR, '..', 'docs', 'data')
const OUT = path.join(DIR, 'ov')
const limitArg = process.argv.indexOf('--limit')
const LIMIT = limitArg > 0 ? Number(process.argv[limitArg + 1]) : Infinity
const meta = JSON.parse(fs.readFileSync(path.join(DATA, 'meta.json'), 'utf8'))
const F = meta.fields, D = meta.dict
const at = (k, i) => (i == null ? null : D[k][i])
const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n))

const groups = new Map()
for (let c = 0; c < meta.chunks; c++) {
  for (const a of JSON.parse(fs.readFileSync(path.join(DATA, `rows-${String(c).padStart(2, '0')}.json`), 'utf8'))) {
    const r = Object.fromEntries(F.map((k, i) => [k, a[i]]))
    const status = at('status', r.status)
    if (status === 'archived' || status === 'missing') continue
    const layers = r.layers.map((i) => at('layers', i))
    const subs = r.sub.map((i) => at('sub', i))
    const url = r.url || `https://github.com/${r.repo}`
    const facts = [
      at('form', r.form),
      r.harnesses.length && `works with ${r.harnesses.map((i) => at('harnesses', i)).join(', ')}`,
      r.stars != null && `${fmt(r.stars)} stars`,
      r.downloads != null && `${fmt(r.downloads)} downloads a month`,
      r.uses != null && `${fmt(r.uses)} installs`,
      r.openrank != null && `activity ${r.openrank}`,
      r.pushed && `changed ${r.pushed}`,
      at('license', r.license),
    ].filter(Boolean).join('; ')
    const tags = r.tags.map((i) => at('tags', i)).slice(0, 10).join(', ')
    const line = `- **${r.name}**${r.repo ? ` (${r.repo})` : ''}: ${(r.description || '').replace(/\s+/g, ' ').slice(0, 300)} [${facts}]${tags ? ` Tags: ${tags}.` : ''} ${url}`
    const key = subs.find((s) => s.startsWith(layers[0] + '/')) || `${layers[0] || 'other'}/general`
    if (!groups.has(key)) groups.set(key, [])
    if (groups.get(key).length < LIMIT) groups.get(key).push(line)
  }
}

fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })
let total = 0
for (const [key, lines] of groups) {
  const [layer, sub] = key.split('/')
  const title = `${meta.layers[layer] || layer}: ${sub.replace(/-/g, ' ')}`
  fs.writeFileSync(path.join(OUT, `${layer}--${sub}.md`), `# OpenAgentMap: ${title}\n\nAI agent tools in the layer "${meta.layers[layer] || layer}", sublayer "${sub.replace(/-/g, ' ')}", most active first. Built ${meta.built.slice(0, 10)}.\n\n${lines.join('\n')}\n`)
  total += lines.length
}
console.error(`ov-export: ${total} entries in ${groups.size} files under ${OUT}`)
