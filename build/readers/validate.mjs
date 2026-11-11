#!/usr/bin/env node
// Checks every data/<id>.jsonl against readers/CONTRACT.md and prints one line per file plus its problems.
//
//     node readers/validate.mjs
import fs from 'node:fs'
import path from 'node:path'

const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data')
const TYPES = new Set(['agent', 'orchestrator', 'framework', 'plugin', 'skill', 'mcp'])
let failed = 0
for (const file of fs.readdirSync(DIR).filter((n) => n.endsWith('.jsonl')).sort()) {
  const problems = {}
  const note = (k) => { problems[k] = (problems[k] || 0) + 1 }
  const types = {}
  const urls = new Set()
  let lines = 0
  for (const line of fs.readFileSync(path.join(DIR, file), 'utf8').split('\n').filter(Boolean)) {
    lines++
    let e
    try { e = JSON.parse(line) } catch { note('not JSON'); continue }
    for (const k of ['name', 'url', 'type', 'source']) if (!e[k]) note(`missing ${k}`)
    if (e.type && !TYPES.has(e.type)) note(`bad type ${e.type}`)
    types[e.type] = (types[e.type] || 0) + 1
    if (e.url && !/^https?:\/\/[^\s]+$/.test(e.url)) note('bad url')
    if (e.repo && !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(e.repo)) note('repo not owner/name lower case')
    for (const k of ['stars', 'downloads', 'uses', 'installs']) if (e[k] != null && !(Number.isFinite(e[k]) && e[k] >= 0)) note(`bad ${k}`)
    if (e.updated && !/^\d{4}-\d{2}-\d{2}$/.test(e.updated)) note('bad updated')
    if (e.description && e.description.length > 300) note('description over 300')
    if (e.description && /\]\(|\*\*|<\/?[a-z]/i.test(e.description)) note('markup in description')
    if (urls.has(e.url)) note('duplicate url')
    urls.add(e.url)
  }
  const bad = Object.entries(problems).filter(([k]) => !/markup|duplicate|over 300/.test(k))
  if (bad.length) failed++
  console.log(`${bad.length ? 'FAIL' : 'ok  '} ${file}: ${lines} lines, ${Object.entries(types).map(([t, n]) => `${t} ${n}`).join(', ')}`)
  for (const [k, n] of Object.entries(problems)) console.log(`       ${k}: ${n}`)
}
process.exit(failed ? 1 : 0)
