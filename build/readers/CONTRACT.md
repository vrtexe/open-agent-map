# Reader contract

Each reader fetches one source and writes its entries as JSON lines. The merge script `library.mjs` reads every `data/<id>.jsonl`.

## Files you own

- `readers/<id>.mjs`: the reader. Node.js 20+ ESM, standard library only (`node:fs`, `node:path`, `node:child_process`, global `fetch`). No npm packages, no Python.
- `data/<id>.jsonl`: one JSON object per line, written by the reader.
- `cache/<id>/`: raw responses, so a rerun within a day does not refetch.

Do not touch any other file.

## Run

`node readers/<id>.mjs` from the library folder (`~/Desktop/ai-agent-tooling-library-2026-11-10`). It must finish on its own, print one summary line to stderr (`<id>: N entries, M pages, K errors`), and exit 0 even when some requests fail. Retry a failed request at most twice with a pause; on HTTP 429 or a `retry-after` header, wait as told.

GitHub calls go through the authenticated CLI: `execFileSync('gh', ['api', ...])`. Never print or store tokens.

## Entry shape

```json
{"name":"playwright-mcp","url":"https://github.com/microsoft/playwright-mcp","repo":"microsoft/playwright-mcp","type":"mcp","category":"Browser automation","description":"Playwright MCP server","source":"<id>","stars":12000,"downloads":40000,"updated":"2026-11-02"}
```

- `name`, `url`, `type`, `source` are required. `type` is one of `agent`, `orchestrator`, `framework`, `plugin`, `skill`, `mcp`.
- `repo` is `owner/name` in lower case when the entry has a GitHub repository, otherwise omit it.
- `stars`, `downloads` (per month), `updated` (YYYY-MM-DD, last push or last release) only when the source gives them. Never invent a value.
- `description`: plain text, at most 300 characters, no markdown.
- One line per project. If the source lists several versions, keep the latest.

## Boundary

Write everything the source returns that fits the categories, even small projects. The merge applies the boundary (at least 10 stars or 500 downloads a month, changed since 2026-05-11). Skip only obvious non-matches (for example a generic web framework that matched a keyword).

## Report back

Reply with: the command you ran, the summary line, the entry count by `type`, three sample lines from the JSONL, and anything about the source that did not work as expected (paging limits, missing fields, blocked endpoints). Keep the reply under 40 lines.
