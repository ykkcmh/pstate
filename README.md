同步的成本，正比于这次有什么新东西值得知道——而不是你的项目有多大。

# pstate

**Incremental project-state sync for AI coding agents.** `pstate` keeps a small, deterministic state document for your project so the next agent does not have to re-read the whole repository. You pay once to understand what changed — not again for how big the repo is.

> Your Claude Code quota runs out mid-task. Run two commands — `pstate sync` and `pstate resume` — and the next agent reads a ≤300-line handoff brief and continues: what the project is for, what is half-done, which test is failing, what is uncommitted, and which modules matter right now.

![pstate 30-second demo](assets/demo.gif)

_A 30-second demo: init, make a half-done login change with a failing test, sync incrementally, and hand off with `pstate resume`._

## The cost bill

Every `sync` ends with a bill. A full re-read is estimated as `characters of non-ignored files / 4`; the run only sends the changed modules' skeletons and harvested notes to the LLM.

![pstate cost bill](assets/bill.png)

```text
pstate sync: 1 files changed, 1 modules semantically updated,
LLM: 1 call, ~1.2k tokens. Full re-read estimate: ~6.6k tokens. Saved ≈ 81.4%.
```

**Hard rule:** if nothing changed, `pstate sync` makes **zero LLM calls** and rewrites **no file** except the manifest's timestamp. That is asserted by tests.

## What it does

- **Change detection first (zero tokens).** In a Git repo: read-only `git diff` + untracked files against the recorded baseline; outside Git: a stat-gated full walk (`size` + `mtime` before reading). `.gitignore`, a built-in ignore table, binary/oversized/minified skips are respected.
- **Skeleton extraction + double hashing.** Exported symbols, function/method signatures, classes/interfaces, route registrations, env/config keys, and imports are extracted with regex/heuristics for **TypeScript/JavaScript and Python**. `contentHash = sha256(full text)`; `ifaceHash = sha256(sorted interface skeleton)`. Comments or implementation-only edits do not invalidate a module when the interface is unchanged; unsupported languages degrade to plain-text files and never block a sync.
- **Free-source harvest.** Module `README.md`, `package.json#description`, docstrings, and module comments can answer responsibility + interface without an LLM (≥60% symbol coverage). Modules with enough documentation get a `source=harvest` summary at zero token cost.
- **Batched LLM summaries.** Remaining dirty modules are packed first-fit-decreasing into requests that stay under `llm.maxInputTokens`; output is strict JSON schema (`response_format: json_schema`, OpenAI-compatible `/chat/completions`). Missing key, `--no-llm`, invalid JSON, or provider errors degrade to a skeleton placeholder instead of failing the run.
- **Cache + symbol verification.** Summaries are cached by module `inputHash`; unchanged materials are reused with zero LLM calls. Any export claimed in `<!-- symbols: ... -->` that is no longer in the current skeleton marks the module `stale`.
- **Deterministic assembly.** `PROJECT.md` and `STATE.md` are assembled by code, never by a model.
- **Freshness on resume.** `resume` compares the manifest with the workspace and prints `fresh`, `facts-behind`, or `stale` based on whether changed files touch the **current task's modules**. It never syncs automatically; for `stale` it tells you to run `pstate sync` first.

## Quick start

Requires **Node.js ≥ 20**.

```bash
# 1. Create the initial state (scans the repo, asks 3 questions, samples entry points + churn hotspots)
npx pstate init --goal "Ship a notes app" --current "Login rejects empty passwords" --done "npm test"

# 2. Work on the code yourself or with an agent...
#    After changes, sync incrementally:
npx pstate sync

# 3. Hand off to the next agent: a ≤300-line brief; add --print for a ≤30-line startup prompt
npx pstate resume
npx pstate resume --print
```

`init` asks only three things — project goal, what you are doing now, and how completion is verified (usually the test command). It samples only entry-point and churn-hot modules (default limit `10`, token budget `60000`); other modules are registered with a one-line "unexplored, about N files" placeholder.

### Commands

| Command | What it does |
| --- | --- |
| `pstate init` | Scan the project, ask 3 questions, summarize sampled modules, write `.project-state/`, append `modules/` and `history/` to `.gitignore`. Flags: `--goal --current --done --budget --max-modules --no-llm --force`. |
| `pstate sync` | Incremental sync: detect changes → re-extract skeletons → harvest free sources → batched LLM only for dirty modules → verify symbols → reassemble `PROJECT.md` / `STATE.md` → update baseline and manifest → print the cost bill. `--dry-run` lists which modules would be rebuilt and why, writing nothing. `--no-llm` never calls a model. |
| `pstate resume` | Print the handoff brief (≤300 lines by default): freshness, goal, current task/next step/verification command, uncommitted changes, static failing-test clues (test file changes + `.only`/`.failing`/`.skip` markers — tests are never executed), task-related module summaries, and a one-line index of everything else. `--print` prints the generic ≤30-line prompt for a new agent. |
| `pstate summarize` | Archive the current `PROJECT.md`, `STATE.md`, and `manifest.json` to `history/<timestamp>-<commit>` and reset the baseline to the current workspace. `--no-ai` is a purely mechanical archive + baseline reset (0 LLM calls, old summaries kept and affected modules marked `stale`). Interactively confirms whether the next step/current task is done; flags `--clear-next`, `--clear-current`, `--set-current <text>`, `--set-next <text>` override. History is never deleted. |
| `pstate --cwd <dir> ...` | Run as if started in another project directory. |

Everything works without an LLM key: `init`/`sync` use harvest or skeleton placeholders (`待补充`), `resume` still has a usable brief, and `summarize --no-ai` never blocks.

## Files written

```text
.project-state/
├── PROJECT.md      # committed: goal + module overview table + module summaries
├── STATE.md        # committed: freshness line + current task + next step + verification command
├── manifest.json   # committed: baseline, files, modules, task, stats (schema version 1)
├── modules/        # gitignored: per-module summaries (cached, regenerated incrementally)
└── history/        # gitignored: checkpoints created by `pstate summarize`, with meta.json
```

`init` appends `<dir>/modules/` and `<dir>/history/` to `.gitignore` (idempotent). `PROJECT.md`, `STATE.md`, and `manifest.json` stay tracked.

## Configuration (`.pstaterc.json`)

All keys are optional; defaults shown:

```json
{
  "dir": ".project-state",
  "moduleDepth": 2,
  "ignore": ["node_modules/**", "dist/**", "*.lock"],
  "llm": {
    "baseUrl": "env:PSTATE_BASE_URL",
    "apiKey": "env:PSTATE_API_KEY",
    "model": "env:PSTATE_MODEL",
    "maxInputTokens": 24000,
    "includeHarvest": true
  },
  "init": { "budget": 60000, "hotModules": 10 },
  "resume": { "briefMaxLines": 300 }
}
```

`env:NAME` reads a value from the environment; values can also be literals. The LLM endpoint must be OpenAI-compatible (`POST <baseUrl>/chat/completions`). Set `PSTATE_BASE_URL`, `PSTATE_API_KEY`, `PSTATE_MODEL` (and optionally `PSTATE_MODEL`). No telemetry, no background process, and no network access other than LLM calls.

## Safety boundary

- **Never sent to an LLM:** `.env*`, `*.pem`, `*.key`, `*credentials*`, `*secret*`. Sensitive files are content-hashed only; their skeletons and text are skipped. Requests carry only skeletons, imports, and harvested text — never full raw source files.
- **Read-only Git:** only `rev-parse`, `diff`, `ls-files`, `log`; `GIT_OPTIONAL_LOCKS=0`. `pstate` never runs `git add/commit/reset/checkout`.
- **No project commands executed:** test markers are found statically; verification commands are printed for you or an agent to run.
- **Only writes inside `<dir>/`** (plus the idempotent `.gitignore` entries at `init`). `history/` is never deleted.

## v0.1 scope and honest limitations

- **Sync is manual in v0.1.** There is no watcher daemon, no GUI, no cloud service, no accounts, no multi-task parallel state, no branch binding, no cross-machine merge, and no `repair`. Agent-hook/manual-trigger automation (e.g. Claude Code hooks) is **on the roadmap**, not in v0.1 — run `pstate sync` yourself after edits.
- **Only TS/JS/Python get skeleton extraction.** Other languages are treated as plain-text files for hashing and basic module material.
- **Regex/heuristic extractors**, not a parser runtime: malformed or exotic syntax degrades a file to plain text instead of failing the project. No native `tree-sitter` dependency in v0.1 (the extractor interface is reserved for it).
- **v0.1 deliberately excludes** CDC chunking, MinHash/LSH dedup, incremental PageRank, budgeted maximum-coverage selection, and embedding-based relevance. Resume relevance uses keyword matching + same-directory/nested proximity; a small bilingual alias table bridges Chinese task words to English identifiers.
- **Summaries are not re-verified semantically** beyond symbol checking: if a module's documented exports disappear, the summary is flagged `stale`; otherwise review the source when precision matters.

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test          # builds, then runs the Vitest suite (fixtures, mocks, snapshots, CLI e2e)
npm pack --dry-run
```

Tests use temporary Git fixtures, deterministic clocks, and a local in-process mock OpenAI-compatible server — CI never touches the network or needs a real API key.

## License

[MIT](LICENSE)
