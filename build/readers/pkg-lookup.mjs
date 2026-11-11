#!/usr/bin/env node
// Looks up the packages published from each GitHub repository with MIN_STARS (default 1000) or more stars, most starred
// first, through ecosyste.ms and keeps the highest monthly download count (npm, PyPI and other registries that report it)
// in cache/pkg.json as {repo: {downloads, package, ecosystem, at}}. Fills the gap left by npm search, which stops at 5,000
// results per keyword and so misses big packages such as @anthropic-ai/claude-code. Entries older than 7 days are fetched again.
//
//     [MIN_STARS=100] node readers/pkg-lookup.mjs   # the API answers in 10 to 30 seconds; 3,000 repositories take about 1.5 hours
import fs from 'node:fs'
import path from 'node:path'

const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '..')
const OUT = path.join(DIR, 'cache', 'pkg.json')
const MIN_STARS = Number(process.env.MIN_STARS || 1000)
const meta = JSON.parse(fs.readFileSync(path.join(DIR, 'cache', 'meta.json'), 'utf8'))
const repos = Object.values(meta).filter((m) => m && !m.isArchived && m.stargazerCount >= MIN_STARS)
  .sort((a, b) => b.stargazerCount - a.stargazerCount).map((m) => m.nameWithOwner)
const store = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {}
const WEEK = 7 * 864e5
const todo = repos.filter((r) => !store[r.toLowerCase()] || Date.now() - store[r.toLowerCase()].at > WEEK)
console.error(`pkg-lookup: ${repos.length} repositories, ${todo.length} to look up`)

async function lookup(repo) {
  const url = `https://packages.ecosyste.ms/api/v1/packages/lookup?repository_url=${encodeURIComponent(`https://github.com/${repo}`)}`
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'open-agent-map (github.com/vrtexe/open-agent-map)' } })
      if (res.status === 404) return { downloads: null }
      if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue }
      const best = (await res.json())
        .filter((p) => p.downloads_period === 'last-month' && p.downloads > 0)
        .sort((a, b) => b.downloads - a.downloads)[0]
      return best ? { downloads: best.downloads, package: best.name, ecosystem: best.ecosystem } : { downloads: null }
    } catch {
      await new Promise((r) => setTimeout(r, 3000))
    }
  }
  return undefined
}

let done = 0, found = 0, failed = 0
const save = () => fs.writeFileSync(OUT, JSON.stringify(store))
async function worker() {
  while (todo.length) {
    const repo = todo.shift()
    const v = await lookup(repo)
    await new Promise((r) => setTimeout(r, 150))
    if (v === undefined) { failed++; continue }
    store[repo.toLowerCase()] = { ...v, at: Date.now() }
    if (v.downloads) found++
    if (++done % 100 === 0) { save(); console.error(`pkg-lookup: ${done} done, ${found} with downloads, ${failed} failed`) }
  }
}
await Promise.all(Array.from({ length: 8 }, worker))
save()
console.error(`pkg-lookup: ${done} done, ${found} with downloads, ${failed} failed`)
