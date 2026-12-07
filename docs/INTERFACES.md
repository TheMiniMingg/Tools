# Core interfaces

This is the contract between the core (`core/`) and everything built on it: the command line and dashboard (`cli/`, `dashboard/`), the local MCP server (`mcp/`), the runner (`runner/`) and project adapters (`adapters/<project>/`). Sections marked **(draft)** are not merged yet; their names are agreed and code can be written against them, but details may still change. Any change to a merged section is announced to the other threads before it lands.

All modules are Node 20+ ES modules with no dependencies. Times in records are UTC ISO strings (`2026-12-07T15:15:00.000Z`); dates are `YYYY-MM-DD` in the calendar's own time zone. Errors carry a stable `code` (see `core/shared/errors.js`): `VALIDATION` (including canonical JSON and parse errors), `CONFLICT`, `INTEGRITY` (with `details.reason` such as `HISTORY_REWRITTEN`, `RECORD_MODIFIED`, `MERGE_COMMIT`, `NON_CANONICAL`), `GIT`, `SYMLINK`, `RETRIES_EXHAUSTED`, `LOCKED` (another process held the checkout's lock for longer than `lockTimeoutMs`), plus rule codes on `RejectedError` such as `RESTORE_NONEMPTY`, `IMPORT_FUTURE`, `IMPORT_CONFLICT`, `IMPORT_ORDER`, `IMPORT_CHAIN`, `IMPORT_TIME`, `IMPORT_DUPLICATE_REQUEST`, and (ledger) `STALE_AMENDMENT`, `WRONG_ARM`.

## 1. Shared library (`core/shared/index.js`)

### Canonical JSON and fingerprints

| Function | What it does |
|---|---|
| `canonicalize(value) -> string` | RFC 8785 text. Rejects NaN, Infinity, `undefined` in arrays, Dates, Maps, class instances, lone surrogates. Object properties set to `undefined` are omitted. |
| `parseStrict(text) -> value` | `JSON.parse` that rejects duplicate keys. Every stored file is read with it. |
| `fingerprint(value) -> 'sha256:<hex>'` | SHA-256 of `canonicalize(value)`. |
| `fingerprintText(textOrBytes)` | SHA-256 of raw bytes (instructions, raw responses). |

### Records

Every stored record has the same envelope:

```js
{
  format: 'ledger.forecast',   // '<area>.<kind>'
  version: 1,                  // formats only ever add versions; old ones stay readable
  stream: 'ledger',            // the chain it belongs to
  seq: 12,                     // 0, 1, 2 ... no gaps
  prev: 'sha256:...',          // fingerprint of record seq-1; null for seq 0
  request_id: 'arm-a:2026-12-07:SPY',  // idempotency key
  written_at: '2026-12-07T15:15:02.123Z',  // the writer's clock, set by the store
  writer: { kind: 'run' | 'owner' | 'observer' | 'system' | 'restore', id: 'arm-a', ... },
  body: { ... },               // format-specific
  fingerprint: 'sha256:...'    // fingerprint of all fields above
}
```

`verifyRecord(r)` checks shape and fingerprint. `registerFormat(format, version, validateBody)` registers a body validator; the store refuses unregistered formats.

### The add-only store

```js
import { openStore } from './core/shared/index.js';
const store = await openStore({ type: 'files', dir: './ledger-data' });
// or { type: 'memory' }
// or { type: 'git', dir: './Mingstreet-Tools-data', branch: 'main', author: { name, email } }
//    git options: push (default true; false commits locally without pushing, still fetches),
//                 offline (default false; true never fetches or pushes),
//                 createBranch (default false; true allows a branch the remote doesn't have yet),
//                 remote (default 'origin'), author (needed where git has no identity, e.g. Actions)
// openStore always uses the system clock. Tests that need another clock build
// `new ChainedStore(backend, { clock })` directly.
```

| Method | What it does |
|---|---|
| `append(stream, build, { requestId }) -> { record, created, mismatch }` | Writes one record. `build(view)` returns `{ format, version, body, writer, request_id? }` or throws to refuse. It is rerun on the fresh state after a lost race, so rules are always checked against the state the record joins. `written_at` always comes from the store's clock and a builder that sets it is refused. Clocks are not compared at write time (a writer can't tell whose clock is wrong); `verifyChain` flags `time_backwards` and `time_future` instead. If `append` throws (network, lock, refused push), calling it again with the same `requestId` is safe. If `requestId` (or the built `request_id`) already exists, nothing is written and the saved record comes back with `created: false`, only once it is confirmed committed and on the remote (git). `mismatch` is `true` if the retry's format, version or body differed from what was saved (the saved content wins), `false` if not, `null` if the builder refused on the retry; the writer is not compared. |
| `read(stream, { fresh }) -> record[]` | All records in seq order, verified. Throws `IntegrityViolation` on a broken chain. |
| `view(stream) -> Promise<StreamView>` | `{ records, head, byRequestId, ofFormat(f), find, filter }`. |
| `get(stream, seq)`, `head(stream)`, `streams()` | Lookups (all async). `read`, `view` and `get` keep older records cached in the process and re-read only the newest shard, so a later edit to an older file is caught by `verifyChain`/`verifyAll`, not by `read`. |
| `verifyChain(stream, { expectHead, now, clockToleranceMs }) -> { ok, stream, count, head, problems }` | Checks from scratch without throwing. Problems: `{ seq, kind, detail }` with kind `gap`, `bad_fingerprint`, `bad_prev`, `non_canonical`, `unreadable`, `symlink`, `misplaced` (a record file anywhere but its own path, e.g. a second copy of a seq), `unexpected_file`, `duplicate_request`, `time_backwards`, `time_future`, and with `expectHead` also `truncated`, `head_mismatch`. `clockToleranceMs` (default 120000) is how far clocks may disagree before `time_backwards`/`time_future` is reported. |
| `anchors() -> { [stream]: { seq, fingerprint } }` | The current head of every stream. Keep these **outside** the store (run summaries, the CLI's local state). |
| `verifyAll({ anchors }) -> { ok, streams, history, problems, warnings }` | Every stream's chain checked against the anchors, stray entries anywhere under `streams/` and `blobs/`, plus the backend's history check (git: every stored file added exactly once and never modified, deleted, renamed or made a link, merge commits included; no merge commit touches stored files; nothing uncommitted; the checkout is not shallow). Extra problem kinds: `bad_blob` (a blob whose bytes don't match its name), stray entries, and the history kinds `shallow_clone`, `history_changed`, `merge_commit`, `added_twice`, `symlink`, `uncommitted` (ignored files included). `warnings` has `no_anchors` when none were given and `new_stream` for a stream the anchors don't know yet (expected the first time a stream is used; anything else is worth a look). Use it in `integrity doctor`, at the start of every scheduled run, and in the weekly report. |
| `checkAndAdvanceAnchors(store, file)` (from `core/shared/anchors.js`) | Runs `verifyAll` against the anchors in `file` (outside the store) and, only if everything is intact, moves them forward. `loadAnchors(file)` reads them. |
| `putBlob(value) -> fp`, `putBlobBytes(textOrBytes) -> fp` | Content-addressed storage for raw responses; idempotent. `fp` is the SHA-256 of the stored bytes (`putBlob` stores canonical JSON, so `fp === fingerprint(value)`). |
| `getBlob(fp)`, `getBlobText(fp)`, `getBlobBytes(fp)`, `hasBlob(fp)`, `listBlobs()` | Read back, verified against the fingerprint. `null` if absent. |
| `beginRestore() -> { importRecord(record) }` | Restore exported records exactly, in seq order: `importRecord` returns `'created'` or `'exists'` (identical record already there, so restoring twice is a no-op). Only streams that were empty when the restore began can receive new records; formats must be registered and request IDs unique. |
| `flush()`, `sync()` | Git only: publish pending commits; pull outside changes. |

**Layout on disk** (local files and the data repository are identical):

```
integrity.config.json
streams/<stream>/<shard>/<seq8>.json     one record per file, canonical JSON + newline
blobs/sha256/<2 hex>/<64 hex>.gz         gzipped raw content
```

**Concurrency.** A record's path depends only on its stream and seq, and files are created exclusively (temp file, then `link`), so two writers can never both write seq N and no half-written file is ever visible. With the git backend each append is a commit that is pushed before `append` returns; a rejected push is rebased, and if the other writer took the same path the commit is dropped and the store retries on the fresh state. Arm A and Arm B can therefore write at the same time without a workflow concurrency group.

**What the chain can and cannot prove.** The chain shows any change to a record that has a successor, any gap and any misplaced copy. It cannot by itself show that the newest records were removed or re-sealed, because nothing follows them. Three things cover that: anchors kept outside the store (`verifyAll({ anchors })`), the git history check (every stored file added once and never changed, merges included), and branch protection that blocks force-pushes on the data repository. A git checkout also refuses, on every sync, incoming commits that rewrite history, change, delete or rename stored files, or merge: it fetches into a quarantine ref and stops writing (`IntegrityViolation`) instead of using them. On a fresh clone (as in GitHub Actions) only the history check and anchors apply, so scheduled runs must check out with full history (`fetch-depth: 0`) and pass the previous anchors in. The clock is the writer's own: records dated well before the previous record or in the future are flagged, but a writer can still date a record anywhere between the newest record and now. The git commit time is set by the same writer, so it is not independent evidence; GitHub's push events and Actions run logs are the outside record of when a run wrote.

**How git writes work.** Each record is one serialized step in the checkout: create the file exclusively, commit, push. A failed commit removes the file again; a record file left uncommitted by a crash is removed on the next sync (it was never published, so the retry rebuilds it). A push that loses a race rebases; if the other writer took the same path, the unpushed record commits are dropped and rebuilt on the fresh state. A push refused for any other reason (permissions, branch protection) fails at once with git's message. Blobs are committed with the next record or on `flush()`. All writers on one checkout share one lock (`.git/integrity.lock`, also across processes), so writes on a checkout are one at a time; writers on separate clones run in parallel and settle races through the push. In Actions, check out with `fetch-depth: 0` and keep `persist-credentials` on (the default) so the store can push, and pass `author`.

**Cost.** Each append reads only the newest record and the newest shard, so in a running process its cost stays flat as a stream grows (a few ms on local files, measured up to 6,000 records). The first load in a new process reads the whole stream (about 1 to 4 s for 3,000 to 10,000 records), as does a full `verifyChain`.

**Request IDs and file names.** The roadmap says a request ID "sets the file name". Here the file name is set by the seq (so two writers can't both take a position), and the request ID is the record's idempotency key, looked up in the stream. The effect the roadmap asks for is the same: a retry returns the saved record instead of adding a duplicate.

**Streams used by the core:** `ledger` (forecasts, amendments, settlements, disputes, closures, plans, runs, settings) and `inspector` (observations, captures).

### Calendars

```js
import { plainCalendar, makeTradingCalendar } from './core/shared/index.js';
```

Every calendar has: `name`, `timezone`, `isTradingDay(date)`, `closeTime(date) -> Date`, `sessionDate(instant) -> date`, `nextTradingDay(date)`, `prevTradingDay(date)`, `addTradingDays(date, n)`, `horizonEnd(referenceTime, n) -> { date, end }` (close of the n-th trading day after the reference session), `tradingDaysBetween(a, b)`.

`plainCalendar({ timezone, closeTime })` is the built-in default. `makeTradingCalendar({ name, timezone, closeTime, earlyCloseTime, holidays, earlyCloses, coverage })` builds an exchange calendar from a holiday list. `coverage` is `[firstDate, lastDate]`; outside it the calendar throws instead of guessing. Inputs are checked when the calendar is built (times as `HH:MM`, a real time zone, early closes on weekdays and before the normal close, no date both a holiday and an early close). Instants passed to `sessionDate` and `horizonEnd` must be Dates or ISO times with a zone; a bare date is refused as ambiguous.

### Config

`integrity.config.json` at the store root. `loadConfig(dir)` returns defaults overlaid with the file, validated; `resolveConfig(partial)` does the same from an object. Unknown settings are refused (typos don't pass silently). `arms` and `instruments` replace the defaults as a whole when present. The file is the starting point; changes made through the tools are saved as `ledger.settings` records, and the ledger (next PR) treats those records as the authority and reports drift between them and the file.

```json
{
  "config_version": 1,
  "project": "mingstreet",
  "instruments": ["SPY", "QQQ"],
  "timezone": "America/New_York",
  "reference_time": "10:15",
  "horizon_trading_days": 1,
  "commit_window_minutes": 15,
  "settle_time": "17:00",
  "caps": { "run_usd": 2, "day_usd": 4 },
  "freshness_seconds": { "quote": 60, "chain": 1200, "daily_bar": 86400 },
  "arms": {
    "A": { "label": "Arm A (Mingstreet MCP)", "forbidden_tools": [] },
    "B": { "label": "Arm B (web search only)", "forbidden_tools": ["mingstreet__*", { "source": "mingstreet" }] }
  },
  "paused": null
}
```

### Session helpers

`normalizeTools(tools)` sorts and normalizes `[{ name, source }]`; `toolsFingerprint(tools)`; `instructionsFingerprint(text)`; `toolMatches(tool, patterns)` (exact name, `prefix*`, or `{ source }`).

## 2. Decision Ledger (`core/ledger/index.js`) (draft)

```js
const ledger = createLedger({ store, calendar, config, clock, captures /* optional: inspector */ });
```

**Writing.** Every write takes `{ requestId, author }` and returns `{ record, created }`. Every write also has a preview, `ledger.prepare.<name>(input, ctx)`, that returns the exact body that would be saved and writes nothing (the dashboard shows it before confirming).

| Call | Record | Notes |
|---|---|---|
| `startRun({ runId, arm, model, instructions, tools, capUsd, trigger })` | `ledger.run` | The session record. `tools` = `[{ name, source }]`. |
| `finishRun(runId, { status, spendUsd, error })` | `ledger.run_end` | |
| `forRun(runId).commitForecast(input, { requestId })` | `ledger.forecast` v1 | Fills arm, run, author and save time from the run. A different `arm` in the input is rejected (`WRONG_ARM`). |
| `commitForecast(input, { requestId, author })` | `ledger.forecast` | An Owner's forecast (no arm). |
| `amendForecast({ forecastId, baseFingerprint, changes, reason })` | `ledger.forecast` vN | Rejected with `STALE_AMENDMENT` if `baseFingerprint` isn't the newest version. Only the original counts in results. |
| `dispute({ forecastId, reason, evidence })` | `ledger.dispute` | |
| `settleManual({ forecastId, value \| y, evidence, note })` | `ledger.settlement` | Also resolves an open dispute. |
| `close({ forecastId, reason })` | `ledger.closure` | Closed without a result. |
| `settleAuto({ outcomeSource, now })` | `ledger.settlement` | Settles every due forecast it can; a missing price leaves it waiting. A different value later becomes a correction (new record, old kept, marked revised). |
| `savePlan(plan)` | `ledger.plan` | The experiment plan, versioned. |
| `changeSettings({ changes, reason })` | `ledger.settings` | Who changed what, when. |

**Forecast input** (generic, plus the built-in `market` template):

```js
{
  subject: 'SPY',
  p: 0.62,                                  // probability the question resolves yes
  reference_time: '2026-12-07T15:15:00Z',
  horizon_trading_days: 1,                  // or horizon_end (ISO)
  question: 'SPY closes above its reference price on 2026-12-08',   // optional for market
  settle: { type: 'threshold', source: 'close', op: '>', threshold: 600.10 } | { type: 'manual' },
  market: {                                 // template; core validates it
    call: 'CALL' | 'PUT' | 'NO_ACTION',     // CALL with p < 0.5 or PUT with p > 0.5 is rejected
    predicted_move_pct: 0.4,
    reference_capture_id: 'cap-2026-12-07T15:15Z',   // the reference price comes from the capture
    option: { right: 'call' | 'put', strike: 600, expiry: '2026-12-11', entry_price: 2.40, bid: 2.35, ask: 2.45, multiplier: 100 }
  },
  reasoning: '...',
  data_used: [
    { kind: 'tool', tool: 'mingstreet__get_stock', args: {...}, response_fingerprint: 'sha256:...', live: false,
      cited: [{ path: 'price', value: 600.10 }] },
    { kind: 'web', url: 'https://...', read_at: '2026-12-07T15:16:00Z' }
  ]
}
```

**Reading.**

| Call | Returns |
|---|---|
| `listForecasts({ arm, subject, status, referenceDate, from, to })` | `ForecastView[]` |
| `getForecast(forecastId)` | `ForecastView`: `{ forecast_id, original, versions[], latest, arm, run, status, labels[], settlement, settlements[], disputes[], scores }`. `status` is `open`, `waiting`, `settled`, `disputed` or `closed`. `labels` include `LATE`, `ARM_CONTAMINATED`, `AMENDED`, `AMENDED_LATE`, `REVISED`. Labels are derived from stored facts every time, never stored. |
| `dueList(now)` | Forecasts past their horizon without a result. |
| `runs({ from, to })` | Run records joined with their end records and forecast counts. |
| `currentPlan()` | The newest plan version. |
| `summary({ from, to, now })` | `{ diff: { mean, ci95, pairs, days, needed }, byArm, counts: { total, open, settled, waiting, disputed, late, contaminated, closed }, warnings[] }` |
| `buildReportData({ from, to, now, benchmarks })` | Summary plus calibration tables, benchmarks, results by instrument, sensitivity (late and contaminated included), and the chain check. `core/ledger/report-format.js` (`renderReport(data)`) turns it into Markdown. |

**Scoring** (`core/ledger/score.js`, pure): `brier(p, y)`, `moveError(predictedPct, actualPct)`, `optionResult({ right, strike, entryPrice, underlyingAtExpiry, multiplier })`. **Benchmarks** (`core/ledger/benchmarks.js`, pure): `coinFlip()`, `historyBaseRate(closes, horizonDays, window = 250)`, `riskNeutralProbAbove({ spot, strike, iv, years, rate })`.

**Outcome source** interface (adapters implement): `getClose(subject, date) -> { status: 'ok', value, as_of, evidence } | { status: 'missing', reason }`. Built-ins: `fileOutcomeSource(path)` (CSV or JSON of `subject,date,close`).

## 3. Inspector (`core/inspector/index.js`) (draft)

```js
const inspector = createInspector({ store, clock, config });
```

| Call | What it does |
|---|---|
| `observe({ source, targets, runId, writer })` | Calls each target through an **observed source**, saves every response (raw text as a blob) and one `inspector.observation` per target, failures included. Request IDs are `runId:index`, so rerunning a run creates nothing new. |
| `saveCapture({ captureId, referenceTime, items })` | The reference capture both arms cite: `inspector.capture` with per-subject prices and blob references to chains and bars. |
| `getCapture(id)`, `latestCapture({ at })` | |
| `listObservations({ tool, subject, from, to, runId })` | |
| `valueAt({ tool, args, path, at })` | The latest observation at or before `at`, with freshness. |
| `checkForecast(forecastView)` | One answer per cited value: `VERIFIED`, `ABSENT`, `UNKNOWN`, `CONFLICT`, `LIVE`, `NOT_RECORDED`, with evidence and reason. |
| `coverage({ from, to })` | Per scheduled run and per day: calls that succeeded, partly succeeded or failed. |

**Observed source** interface (adapters implement): `{ name, call(target) -> { status: 'ok' | 'partial' | 'failed', text, json, error, ms }, describe(target, json) -> { as_of, generated_at, source_time, warnings, slim, missing: [fields] } }`. Built-ins: `urlSource()` and `folderSource(dir)`.

## 4. Ownership

| Path | Owner thread |
|---|---|
| `core/` (except `core/ledger/report-format.js`), `mcp/`, `adapters/mingstreet/observe.js`, `adapters/mingstreet/observer-targets.js`, `docs/INTERFACES.md` | Core |
| `cli/`, `dashboard/`, `core/ledger/report-format.js` | Dashboard and command line |
| `runner/`, `.github/workflows/` (except `ci.yml`), the rest of `adapters/mingstreet/` | Daily forecasting automation |
