#!/usr/bin/env node
// Fetches OpenDigger's OpenRank (an activity score from issues, pull requests, reviews and contributors) for every
// GitHub repository the library knows, into cache/openrank.json as {repo: {month, value, trend[6]}} or null.
// Resumes where it stopped; entries older than 7 days are fetched again.
//
//     node readers/openrank.mjs
import fs from 'node:fs'
import path from 'node:path'

const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '..')
const OUT = path.join(DIR, 'cache', 'openrank.json')
const meta = JSON.parse(fs.readFileSync(path.join(DIR, 'cache', 'meta.json'), 'utf8'))
const repos = Object.entries(meta).filter(([, m]) => m && !m.isArchived).map(([, m]) => m.nameWithOwner)
const store = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {}
const WEEK = 7 * 864e5
const todo = repos.filter((r) => !store[r.toLowerCase()] || Date.now() - (store[r.toLowerCase()].at || 0) > WEEK)
console.error(`openrank: ${repos.length} repositories, ${todo.length} to fetch`)

async function get(repo) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`https://oss.open-digger.cn/github/${repo}/openrank.json`, { signal: AbortSignal.timeout(20000) })
      if (res.status === 404 || res.status === 403) return null
      if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 3000 * (attempt + 1))); continue }
      const data = await res.json()
      const months = Object.keys(data).filter((k) => /^\d{4}-\d{2}$/.test(k)).sort()
      if (!months.length) return null
      const last = months.slice(-6)
      return { month: last.at(-1), value: Math.round(data[last.at(-1)] * 100) / 100, trend: last.map((m) => Math.round(data[m] * 100) / 100) }
    } catch {
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
  return undefined
}

let done = 0, found = 0, failed = 0
const save = () => fs.writeFileSync(OUT, JSON.stringify(store))
async function worker() {
  while (todo.length) {
    const repo = todo.shift()
    const v = await get(repo)
    if (v === undefined) { failed++; continue }
    store[repo.toLowerCase()] = v ? { ...v, at: Date.now() } : { none: true, at: Date.now() }
    if (v) found++
    if (++done % 2000 === 0) { save(); console.error(`openrank: ${done} done, ${found} with data, ${failed} failed`) }
  }
}
await Promise.all(Array.from({ length: 8 }, worker))
save()
console.error(`openrank: ${done} done, ${found} with data, ${failed} failed`)
