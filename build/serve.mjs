#!/usr/bin/env node
// Serves ../docs on http://127.0.0.1:8080 for a local preview; browsers do not load data with fetch from file:// pages.
//
//     node serve.mjs [port]
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs')
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }
const port = Number(process.argv[2] || 8080)
http.createServer((req, res) => {
  const file = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html'))
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404).end('Not found'); return }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' })
  fs.createReadStream(file).pipe(res)
}).listen(port, '127.0.0.1', () => console.log(`OpenAgentMap on http://127.0.0.1:${port}`))
