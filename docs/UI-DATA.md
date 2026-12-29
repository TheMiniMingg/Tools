# Dashboard and command-line data

The dashboard (`integrity open`), the `integrity` command and the weekly report all read one object: the **dashboard snapshot**. Core builds it (`ledger.buildSnapshot({ now })`); the front ends only pick and format. None of them computes a score, so all three always show the same numbers.

The full worked example is the demo data in [`dashboard/demo/fixtures.js`](../dashboard/demo/fixtures.js): every field the pages read is there, in ten scenarios. To see one, run `node cli/integrity.js status --demo --json` (it prints the summary keys only), or use `--demo main`, `--demo chain` and so on. `--demo` takes only a scenario name, so `--demo status` is not read as one. For the whole snapshot of a scenario, load the fixtures, or call `demoBackend(name).snapshot()` from Node.

## The backend

`cli/lib/backend.js` gives both front ends the same three calls, plus an optional `usage()`. The dashboard server (`dashboard/server.js`) puts them behind HTTP; the command line calls them directly.

| Call | HTTP (dashboard) | Returns |
|---|---|---|
| `snapshot(project, { pull? })` | `GET /api/snapshot?project=` (always with `pull: true`) | The snapshot below. With `pull: true` a git data repository is pulled first, so a page that stays open sees what others saved; without it (every command, which has just opened the repository) only the copy on this computer is read. A pull that fails never fails the snapshot: it comes from the last copy, marked `stale`. A pull waits at most 30 seconds for the network. |
| `get(path)` | `GET /api/responses/<fingerprint>`, `GET /api/captures/<id>` | A saved response (`kind: 'response'`, `json`, `highlight`, `cited`, `answer`) or a reference capture (`kind: 'capture'`, `rows [{ symbol, price }]`). |
| `post(path, body)` | `POST /api/…` | A write, or its preview. |
| `usage(event)` (optional) | `POST /api/usage` with exactly `{ event: 'visit' \| 'open' }` (anything else is `400 BAD_EVENT`) | Nothing. The page counts its own use (for the pilot's usage check) in the browser and passes each event here; a backend that keeps them stores them with the project's records. Without it the events are dropped. |

`demoBackend(scenario)` serves the made-up data. `ledgerBackend({ data, env, cwd })` serves the real records through core's `openDashboardBackend()`; while core's ledger isn't in the copy it says so (`NOT_READY`), and every command suggests `--demo`.

How `ledgerBackend` opens a project:

- **The data repository** is `--data <folder>`, else `INTEGRITY_DATA`, else the current folder. It must hold `integrity.config.json` (else `NO_DATA`, which says how to point at it). A git checkout is opened as a git store, so a save is committed and pushed like the runs' records (`INTEGRITY_OFFLINE=1` opens it read only: nothing is fetched or pushed, and saves are refused); any other folder as a files store. A git checkout is always opened with the commits and records a person accepted in the anchors file (`acceptCommits`, `acceptDuplicates`; see `acceptHistory` in INTERFACES.md), read from `INTEGRITY_ANCHORS` (a local copy of the custody branch's anchors file), or from restore's `--anchors`. With neither, both lists are empty, so nothing extra is accepted; an anchors file that can't be read is `BAD_ANCHORS`.
- **Who saves** is `INTEGRITY_USER`, else the data repository's `git config user.name`, else the computer's user name; `snapshot.identity` says which.
- **The project's own parts** come from `adapters/<project>/dashboard.js`, where `<project>` is `project` in `integrity.config.json`. It exports `dashboard({ dir, config, store, env })`, returning any of `{ calendar, inspector: { liveTools, describe }, snapshotOptions }` (for `buildSnapshot`: `project` names such as `tested` and `arms`, `observerSlots`, `slotsText`, `benchmarks`, `explore`). Without one, the project gets a calendar where every day counts, no benchmarks, and its names from the config (`project`, `arms.<X>.label`).
- Suggested commands carry the same `--data` (quoted when needed), `--project` and `--demo`, so they paste as they are.

### Writes

Every write takes `body.rev` (the snapshot's `rev`; a different or missing one is refused with `409 STALE_PAGE`) and `body.preview`. With `preview: true` nothing is saved and the answer carries the exact `record` that would be (core's `ledger.prepare.<name>`). Without it, `body.request_id` makes a retry safe. Answers are `{ status, ok: true, record, warnings?, note?, … }` or `{ status, ok: false, code, error }`; `error` is a sentence for the reader and says that nothing was saved, except in the two unsure cases below.

| Path | Body | Ledger call | Extra in the answer |
|---|---|---|---|
| `/api/disputes` | `outcome_id, reason, evidence?, proposed_close?` | `dispute` | |
| `/api/settlements` | `outcome_id, close, evidence, source_time?` | `settleManual` (also resolves an open dispute) | `effects [{ forecast_id, arm, p, before, after }]`, each side `{ close, y, brier }` |
| `/api/disputes/reject` | `outcome_id, reason, evidence?` | `rejectDispute` | |
| `/api/closures` | `outcome_id, reason` | `close` | |
| `/api/reviews` | `target, kind, note` | `markReviewed` | |
| `/api/pause` | `reason, scope: all \| arms \| observer, until?` (ISO time) | `changeSettings` | `estimate { arm_days[], forecasts, observer_runs, per_day, crosses_main_start, crosses_end, end_date }`. Refused with `FINISHED` once the experiment has ended. |
| `/api/resume` | `reason?` | `changeSettings` | |
| `/api/settings` | `key, value, reason?, label?` | `changeSettings` | `plan_change`; `warnings` when a lower cap would have stopped recent runs (a reason is then required) |
| `/api/settings/reset` | `section, reason?` | `changeSettings` | as above |
| `/api/keys/new`, `/api/keys/test`, `/api/keys/rotate` | `id, key?` | keychain and Actions secrets | `key` (new), `ms` (test) |

The page saves exactly the body it last previewed: an edit that changes the body disables Save until the new preview is back. A settings change carries the page's sentence for it (`label`); the backend stores it in the record as `changes[].description`, so the preview shows it. The settle form never fills in Evidence for you. In the command line, `--yes` refuses a save whose preview carries `warnings` unless `--accept-warnings` is given too (`CHECK_WARNING`).

Values the real backend must check for `/api/settings` (the page checks them too, but the backend is the guard): horizon a whole number of trading days from 1 to 20; commit window whole minutes from 5 to 60; caps in dollars and cents from 0.10 to 1000; freshness whole seconds (quotes, 1 to 86,400), minutes (chains, 1 to 1,440) or trading days (bars, 1 to 30); the reference time `HH:MM` (00:00 to 23:59).

A result is named `SUBJECT@DATE` (the close both arms' forecasts settle on). Core's calls take a `forecastId`; the real backend maps the result (`outcome_id`) to its forecasts.

The real backend must check what it is sent, because the server only checks the shape: `key` on `/api/settings` must be one of the known setting keys (anything else is `UNKNOWN_SETTING`), `section` one of the known sections, and every `outcome_id`, `target` and key `id` must name something that exists (`NOT_FOUND`, `BAD_TARGET`, `BAD_KEY`). Text fields are stored as given and shown as text, never as HTML.

Error codes the pages and the command line expect: `NOT_FOUND`, `NOT_SETTLED`, `ALREADY_DISPUTED`, `REASON_REQUIRED`, `NOT_DUE`, `ALREADY_SETTLED`, `CLOSED`, `BAD_VALUE`, `EVIDENCE_REQUIRED`, `SAME_CLOSE`, `NO_OPEN_DISPUTE`, `BAD_TARGET`, `BAD_KIND`, `ALREADY_REVIEWED`, `NOTE_REQUIRED`, `ALREADY_PAUSED`, `BAD_UNTIL`, `FINISHED`, `CHECK_WARNING` (command line only), `NOT_PAUSED`, `UNKNOWN_SETTING`, `NO_CHANGE`, `UNKNOWN_SECTION`, `BAD_KEY`, `STALE_PAGE`.

Two answers mean the save may have gone through, so neither front end ever says "nothing was saved" for them: `503` with `maybe_saved: true` (the store or network failed: `REMOTE_UNAVAILABLE`, `LOCKED`, `RETRIES_EXHAUSTED`) and `ok: false` with `partial: true` (a write of several records stopped part way). Both are finished by sending the same request again with the same `request_id`; core never saves it twice. The dashboard keeps the dialog open with the same request and a **Try again** button. The command line prints itself again with `--request-id <id>` (every save command takes it). A preview that gets `maybe_saved` saved nothing, and both front ends say so. Both use `unsureText(res)` (core/ledger/report-format.js, copied in util.js) for the sentence.

A preview or a save may carry `note`: a sentence the reader must see, such as "the setting is already in force, but the plan never recorded it" (a plan setting saved again after an interrupted change; the preview then has `plan_change: true` and `record.changes[]`, and a reason is required). Both front ends show it above the record, and after a save the note replaces the usual "Saved" line.

A preview's `record` may carry the stored `body` beside a flattened copy (core's shape). The command line then shows `format` and the `body` fields, which is what is saved; the dashboard shows the whole answer. The dashboard asks for a preview only once every required field is filled in.

### The local server

`startServer({ backend, port = 4317 })` listens on 127.0.0.1 only and returns `{ url(hash, project?), origin, key, port, close() }`. `integrity open` uses port 4317 so the address stays the same from day to day; if that port is busy it picks a free one and says so (unless `--port` was given, in which case it stops with an error). Port `0` always picks a free one.

- **Key.** A random key (24 bytes) goes in the link as `?k=`. The page moves it to the tab's session storage, takes it out of the address and sends it as `x-integrity-key` on every API call. A wrong or missing key gets `401`.
- **Host.** Every request must be addressed to `127.0.0.1:<port>` or `localhost:<port>`; anything else gets `421`. That stops a website from pointing its own name at this computer (DNS rebinding).
- **Saves.** `POST` needs `content-type: application/json`, an object body of at most 64 KB, and, when the browser sends an `Origin`, this server's own origin (`403` otherwise).
- **Headers.** A strict content security policy (scripts only from the page itself, no framing), `no-referrer`, `nosniff`, `no-store`.
- Backend answers always go out as JSON. A backend error becomes `500` with its `code` and message; the server keeps running.
- Paths must start with a single `/`. `POST` goes only to the write paths above and `/api/usage` (anything else is `404`). Saved-response and capture IDs are decoded once and must be plain IDs.
- A backend `snapshot` or `get` that doesn't return an object gets `502 BAD_BACKEND`; a status it names is used only when it fits the answer: 200 to 299 (not 204 or 205) for `ok: true`, 400 to 599 for `ok: false`. Paths with a backslash are refused.
- **Known limits.** The link with the key is handed to the system's browser opener, so while a new browser starts it can be visible to other accounts on the same computer (in the process list), and it stays in the browser history. The key only works while `integrity open` runs, and the server answers on 127.0.0.1 only. The dashboard's fixed text (the 17:00 settlement, the observer's five daily times) describes the first project's schedule; every time it shows from records is in the project's time zone (or UTC, by choice in Settings). While the chain check fails, no result, interval, benchmark, sensitivity figure or score is given out, in text or JSON. Both front ends pass every snapshot through the same rule (`holdView` in report-format.js, and its copy in dashboard/public/util.js): forecasts lose `scores`, `held_score` and their option's `result` and `value_at_expiry`; `summary.diff`, `pilot`, `byArm` and `simple.brier` become `null`; `experiment` keeps its `plan`, `measure_stage` and `gaps` but its `series`, `sensitivity` and `by_instrument` are emptied and `calibration`, `benchmarks`, `no_action`, `move` and `options` become `null` (with `experiment.on_hold: true`); and Explore is on hold. Write answers are filtered too (`holdAnswer`): a settle preview's `effects[].before/after` keep `close` and `y` but `brier` is `null`, in the dashboard and in `--json`. The data checks (`data`) stay: they count records, not scores. The backend should apply both rules too. A tests file (tests/ui/hold.test.js) checks that the two copies agree and that every page renders on hold at every stage. A snapshot with `stage: null` (no plan saved) gets the verdict "No experiment plan saved yet" and a report with no comparison section.

`--json` is for the data commands (status, runs, report, explore, ledger list and show, and the saves). Help, `--version`, `open` and errors print text; an error under `--json` leaves stdout empty and exits non-zero.

## The snapshot

`broken: true` means a record can't be read: every page but Recovery says so and points to it, and the command line refuses everything but `status` and `open` (whose Recovery page `status` points to). `broken: 'calendar'` means the trading calendar ends before today (the records are fine): every page, Recovery included, says to extend the calendar and offers **Check again**, the chain banner is not shown, and `integrity status` says the same and exits 1. Both shapes are otherwise the same: `rev` null, no forecasts, and `stage`, `experiment`, `explore`, `data`, `schedule` and `today` null.


`format: 'dashboard.snapshot'`, `version: 1`. Times are ISO 8601 in UTC; calendar dates are `YYYY-MM-DD` in the project's time zone (`settings.tz`).

| Key | What |
|---|---|
| `rev`, `generated_at`, `now` | `rev` changes with every write to the ledger. `generated_at` is when the data was read ("Data as of"); in a `stale` snapshot, when the data repository was last read. The page asks every minute and offers **Newer data: update** only when something other than these times changed (`sameData` in util.js). |
| `demo` | `true` for made-up data; the dashboard then shows a banner. |
| `stale` | `{ since, kind, message, detail? }` when the data repository couldn't be read and this is the last copy; else absent. `since` is when it was last read. `kind` is `unreachable`, `busy` (another command holds this copy), `refused` (the store's check refused what it found, such as a rewritten history) or `failed`; the last two carry the store's own words in `detail`. |
| `project`, `projects[]` | `{ id, name, kind, data_repo, release }` (`kind` is a free label such as `'market'`; a project is a simple one, with Owner forecasts only, when `stage` is `null`, and both front ends use that test), and optionally `timezone` (IANA name; else `settings.tz`, else UTC), `tested` (the name of the tool being tested, used in the finished verdict: "With X, forecasts were …"; without it the verdict says "Arm A’s forecasts …") and `arms { A, B }` (a short description of each arm for the report). Core itself names no project: these come from the project's settings. |
| `user`, `identity` | Who saves (the data repository's git user name) and where that name comes from. |
| `chain` | `{ ok, checked_at, records, streams, problems[] }`. When `ok` is false, every result is on hold (`summary.on_hold`). |
| `stage` | `{ name: pilot \| main \| complete, day, days, pilot_days, main_days, main_start, end_date }`, or `null` for a simple project. |
| `summary` | `diff` and `pilot` (from `clustered`: `{ mean, ci95, pairs, days, se, a_mean, b_mean, min_days }`), `byArm`, `counts` (including `missing_by` and `by_stage`), `on_hold`, `warnings[]`; `simple { n, settled, brier }` for a simple project. |
| `attention[]` | `{ key, kind, level: bad \| warn \| info, title, detail, href, action, at, target, date, review_kind, reviewable, records? }`. `records [{ label, stream, seq }]` become links in the weekly report. |
| `forecasts[]` | Forecast views as the pages show them: `id, arm, subject, date, stage, call, p, move, ref_time, ref_price, capture_id, horizon_date, window_end, saved_at, run_id, outcome_id, status, labels[], check, settlement, settlements[], scores, held_score, data_used[], versions[], dispute, closure, fingerprint`. |
| `today` | `{ date, trading, runs[], spend { day, cap_day, cap_run }, due_today, next_run }`. |
| `runs` | `list[]` (run rows with `saved, late, contaminated, log[]`), `month`, `months[]` (`{ label, spend, days_left, day_cap, cap_month, pace, finished, … }`), `observer`. |
| `schedule`, `paused` | Next scheduled times; the pause `{ by, at, reason, scope, until, missed[] }` or `null`. |
| `experiment` | `plan`, `series`, `gaps`, `calibration`, `by_instrument`, `benchmarks`, `no_action`, `move`, `options`, `sensitivity[]`. |
| `explore` | See below. `null` for a simple project; `{ scope, on_hold: true, instruments_planned }` while the chain check fails. |
| `data` | The inspector's numbers: `summary` (the rate is rounded down), `arm_a`, `checks`, `check_rows`, `coverage`, `observations`. |
| `settings`, `settings_log[]`, `reviews[]` | Effective settings (from the records), every change, every review. |
| Names in the pages | The pages never name a project: the tested source is `project.tested` and the arms are `project.arms`. A forecast's `tools[]` (`{ name, source }`) and `pages[]` (`{ url, at, contaminated? }`) show on its page; a page is marked as blocked when `contaminated` is true, or, without it, when its address matches `settings.arm_b_blocked`. A writer (`saved_by`, `by`) may be a string or `{ kind, id }`; the pages show the `id`. |

### `explore`

Built by [`core/ledger/explore.js`](../core/ledger/explore.js) (`buildExplore`) from the same matched pairs as the main result. None of it is in the plan, so none of it changes the answer. Every pair must be settled and scored: a valid date, each chance from 0 to 1, the same outcome `y` for both forecasts, `scores.brier` equal to (p − y)², a known call, `diff` = `a` − `b`, and no pair twice. Otherwise `buildExplore` throws a `RangeError` naming the pair. The decomposition's parts are worked out from the rounded per-arm numbers it shows, and banding takes what's left.

`scope, pairs, days, instruments_planned`, then `decomposition` (per arm, plus `diff` whose parts add up to `total`, and `noise`), `agreement` (`cells`, `opposite { n, a_right, b_right, a_pct, b_pct, few, min_pairs }`, `same`; below `min_pairs` (20) the shares are `null` and `few` is true), `overall`, `min_days` (5), `conditions [{ key, label, note, rows[] }]` (each row a `clustered` result plus `few_days`), `cuts`, `chance_any`, `grid { subjects, days, gaps, cells }`, `instruments[]`, `excluded[]`, `rolling[]`, `confidence { A, B }`, `moves { A, B }`, `cost[]` and `cost_diff`. With no pairs yet: `{ scope, pairs: 0, days: 0, instruments_planned, empty: true }`.

Condition groups that need project details come from options: the market instrument (`market { subject, reference }`, for the `market` and `volatility` groups), the list of funds (`funds[]`, for `kind`) and the event-risk tool (`eventRisk { tool, levels, label, note }`, for `event-risk`; `label` and `note` are the group's heading and footnote). Without them those groups are left out.

## The weekly report

`core/ledger/report-format.js` turns report data into Markdown (`renderReport`) and a run into the GitHub Actions job summary (`renderRunSummary`). Report data comes from core's `buildReportData`, or, for the demo, from `reportDataFromSnapshot(snapshot, { from, to, week })`. The command line and the report use this file's wording (verdicts, intervals, the month line, the next step for each attention item). The dashboard is plain browser code and can't import it, so it keeps its own copy of the same number formats (`dashboard/public/util.js`, checked against this file by a test) and sentences (`dashboard/public/pages.js`); a change to one needs the same change in the other. `renderRunSummary(run, fs, { timezone, tested })` takes the project's time zone and tested tool as options. Report data carries `demo` (the report then says it's made up), `run_days` (days with runs in the period) and `period` (`future`, `before`, `pilot`, `both` or `main`) so a report for an old or future week says which part of the experiment it covers.

## Export and restore

`integrity export` and `integrity restore` work on the data repository's store itself, through core's `writeExport`, `checkExportFile` and `restoreFile` (core/shared/export.js); they don't use the dashboard backend, and they refuse `--demo`. Both load core's ledger and inspector first, so every record format is registered and every body is judged.

- **Export** writes one file of checked JSON lines (`--out`, else `integrity-export-<project>-<date>.jsonl` in the current folder). It refuses a path inside the data repository (a stray file there is an uncommitted file the chain check reports; compared after following links, and without letter case on macOS and Windows), a folder, and an existing file (checked just before writing; core itself would replace one). A git checkout is fetched first; records not yet pushed are core's `CONFLICT`. With `INTEGRITY_OFFLINE=1` nothing is fetched, and the export says it holds only what this copy has.
- **Restore** needs `--anchors <file>` (the anchors file kept outside the data repository) or, on purpose, `--no-anchors`. An anchors path that doesn't exist, and a file with no heads (blank, emptied, or custody never started), are refused: core reads all of those as "no anchors", which would turn the forgery check off. Only `--no-anchors` runs the check with `anchors: null`, and the output says it checked for damage only. The file's `accepted_duplicates` are passed as `acceptedDuplicates`, only together with its heads. The anchors pin each stream up to its anchored head: records past it, and streams the anchors don't name, are checked for damage only, and the output lists them. Pass the copy of the anchors file saved with the export (export says to keep one): core refuses an export older than the anchors' heads, and the message then says so. A part export (`--streams`) is checked against the anchors of the streams it holds, and anchored streams it lacks are named. The whole file is checked before the data repository is opened, so `--dry-run` needs no data repository. A git checkout opened with `INTEGRITY_OFFLINE=1` is read only, so restore refuses it before asking. Then it asks (or `--yes`) and restores; core refuses a store that holds other records (`RESTORE_NONEMPTY`) or a file that changed meanwhile (`RESTORE_CHANGED`). Before asking it says how many records the data repository already holds (a restore that stopped part way, or the repository the export came from); when nothing is added it says so, and the advice to restart custody is given only after restoring into an empty repository. A failure while writing (a `CONFLICT` included) says that part may already be restored: running the same command again adds only what's missing, and a second restore of the same export creates nothing.
- **After a restore** into a new repository, keep the old anchors file as evidence. The anchor check sees a new repository, so custody is started again on purpose (`checkAndAdvanceAnchors(..., { initialize: true })` in a new anchors file); see `checkAndAdvanceAnchors` in docs/INTERFACES.md.
- A record naming a blob the store lacks fails the export (core's `INTEGRITY`). Only once a person has checked that the field is free text, not a link to a blob, is `--missing-blob-ok <fingerprint>` passed (to the export and the restore).
