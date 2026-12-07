# Core interfaces

This is the contract between the core (`core/`) and everything built on it: the command line and dashboard (`cli/`, `dashboard/`), the local MCP server (`mcp/`), the runner (`runner/`) and project adapters (`adapters/<project>/`). Sections marked **(draft)** are not merged yet; their names are agreed and code can be written against them, but details may still change. Any change to a merged section is announced to the other threads before it lands.

All modules are Node 20+ ES modules with no dependencies. Times in records are UTC ISO strings (`2026-12-07T15:15:00.000Z`); dates are `YYYY-MM-DD` in the calendar's own time zone. Errors carry a stable `code` (see `core/shared/errors.js`): `VALIDATION` (including canonical JSON and parse errors), `CONFLICT`, `INTEGRITY` (with `details.reason` such as `HISTORY_REWRITTEN`, `RECORD_MODIFIED`, `MERGE_COMMIT`, `GIT_ATTRIBUTES`, `NON_CANONICAL`, `UNREADABLE` (a damaged record file), `WORKING_TREE_MODIFIED`, `UNCOMMITTED_RECORDS`, `BAD_ADDITION` (a commit adds something that is not a valid record or blob), `CASE_VARIANT` (a commit adds a path such as `Streams/...` or `.GitAttributes` that a case-insensitive disk would treat as stored or as an attribute file, or any path with non-ASCII characters), `DUPLICATE_REQUEST` (a commit adds a record that reuses a request ID already in its stream); history violations carry `details.commits`, the full ids to pass to `acceptHistory`), `GIT`, `SYMLINK`, `RETRIES_EXHAUSTED`, `LOCKED` (another process held the checkout's lock for longer than `lockTimeoutMs`), plus rule codes on `RejectedError` such as `RESTORE_NONEMPTY`, `IMPORT_CONFLICT`, `IMPORT_ORDER`, `IMPORT_CHAIN`, `IMPORT_DUPLICATE_REQUEST`, and (ledger) `STALE_AMENDMENT`, `WRONG_ARM`.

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
//                 offline (default false; true never fetches or pushes, and refuses writes: read only),
//                 acceptCommits (full commit ids a person accepted; see acceptHistory),
//                 createBranch (default false; true allows a branch the remote doesn't have yet),
//                 remote (default 'origin'), author (needed where git has no identity, e.g. Actions),
//                 writeTimeoutMs (default 300000: an append that can't finish by then fails with
//                   REMOTE_UNAVAILABLE; retrying later with the same requestId is safe)
// openStore always uses the system clock. Tests that need another clock build
// `new ChainedStore(backend, { clock })` directly.
```

| Method | What it does |
|---|---|
| `append(stream, build, { requestId }) -> { record, created, mismatch }` | Writes one record. `build(view)` returns `{ format, version, body, writer, request_id? }` or throws to refuse. It is rerun on the fresh state after a lost race, so rules are always checked against the state the record joins. `written_at` always comes from the store's clock and a builder that sets it is refused. The body is sealed as a plain JSON snapshot, and the exact stored text must read back (bodies nested deeper than about 500 levels are refused). Clocks are not compared at write time (a writer can't tell whose clock is wrong); `verifyChain` flags `time_backwards` and `time_future` instead. If `append` throws (network, lock, refused push), calling it again with the same `requestId` is safe. If `requestId` (or the built `request_id`) already exists, nothing is written and the saved record comes back with `created: false`, only once that exact record (byte for byte) is confirmed committed and on the remote (git); a leftover unpublished copy is withdrawn and the record is written fresh. The builder is still called once on such a retry, only to compute `mismatch`, so keep builders free of side effects. `mismatch` is `true` if the retry's format, version or body differed from what was saved (the saved content wins), `false` if not, `null` if the builder refused on the retry; the writer is not compared. |
| `read(stream, { fresh }) -> record[]` | All records in seq order, verified, as a frozen copy (changing it can't disturb the store). Throws `IntegrityViolation` on a broken chain. Files that operating systems drop into folders (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `._*`) are ignored here and reported as warnings by the checks. |
| `view(stream) -> Promise<StreamView>` | `{ records, head, byRequestId, ofFormat(f), find, filter }`. |
| `get(stream, seq)`, `head(stream)`, `streams()` | Lookups (all async). `read`, `view` and `get` keep older records cached in the process and re-read only the newest shard, so a later edit to an older file is caught by `verifyChain`/`verifyAll`, not by `read`. |
| `verifyChain(stream, { expectHead, now, clockToleranceMs }) -> { ok, stream, count, head, problems, warnings }` | Checks from scratch without throwing. Problems: `{ seq, kind, detail }` with kind `gap`, `bad_fingerprint`, `bad_prev`, `non_canonical`, `unreadable`, `symlink`, `misplaced` (a record file anywhere but its own path, e.g. a second copy of a seq), `unexpected_file`, `duplicate_request`, and with `expectHead` also `truncated`, `head_mismatch`. `ok` is true when there are no problems. **Warnings** don't fail the check: `time_backwards` and `time_future` (a writer's clock was off by more than `clockToleranceMs`, default 120000, or a record was backdated; `time_backwards` compares each record with the one before it and with the latest time so far: a run of records behind the latest is flagged where it starts and again each time it sinks a further tolerance lower (the detail gives the real gap), so backdating in small steps is caught while one record from a clock far ahead is flagged once rather than every honest record after it; inside such a run a second, shallower run is tracked the same way, so backdating that starts after a glitch from a clock far ahead is still caught; `time_future` is judged against `now`, so it disappears once that time has passed, while `time_backwards` stays; records can't be changed, so these stay forever and must not block anything) and `os_junk`. Show warnings to people; never ignore them silently. |
| `anchors() -> { [stream]: { seq, fingerprint } }` | The current head of every stream. Keep these **outside** the store (run summaries, the CLI's local state). |
| `verifyAll({ anchors }) -> { ok, streams, history, problems, warnings }` | Every stream's chain checked against the anchors, stray entries anywhere under `streams/` and `blobs/`, plus the backend's history check (git: every stored file added exactly once and never modified, deleted, renamed or made a link, merge commits included; no merge commit touches stored files; no path that differs from a stored path only in letter case; nothing uncommitted; the checkout is not shallow). Extra problem kinds: `bad_blob` (a blob whose bytes don't match its name), stray entries (including committed temp files), and the history kinds `shallow_clone`, `history_changed`, `merge_commit`, `added_twice`, `symlink`, `uncommitted` (ignored files included, and any committed file whose bytes differ from the commit), `index_flags` (assume-unchanged or skip-worktree set on stored files), `git_attributes` (a `.gitattributes` or `.gitmodules` anywhere in the checkout or its history, or `.git/info/attributes`: these can change how stored files are written), `case_variant`. Problems in commits a person accepted (`acceptHistory`) are `accepted_history` warnings instead. Stray files (neither records nor blobs, such as `.DS_Store`) may be added and deleted any number of times. `warnings` also has the chains' warnings, `os_junk`, `pending_blob` (an intact blob saved but not yet committed), `no_anchors` when none were given, and `new_stream` for a stream the anchors don't know yet (expected the first time a stream is used; anything else is worth a look). Use it in `integrity doctor`, at the start of every scheduled run, and in the weekly report. |
| `checkAndAdvanceAnchors(store, file, { initialize, acknowledge, acknowledgeStreams }) -> { ok, reason, detail, check, anchors, unreviewed }` (from `core/shared/index.js`) | Publishes pending work, fetches the latest records (`SYNC_FAILED` if it can't), runs `verifyAll` against the anchors in `file` (kept outside the store), and if there are no problems moves the anchors forward to exactly the heads it just checked, all while the store and the file's own lock are held. The file is `{ "custody": 1, "started_at", "checked_at", "newest_at", "heads": { stream: { seq, fingerprint } }, "unreviewed": [{ stream, seq, kind, detail }], "accepted_commits": [{ commit, reason, accepted_at }], "accepted_duplicates": [{ stream, seq, reason, accepted_at }] }`: `started_at` is when custody started (never changes), `checked_at` the checker's clock just before the last successful check fetched (so everything published by then was seen), `newest_at` the `written_at` of the newest record ever anchored, ignoring records dated in the future (from the records, so it survives an emptied `heads`). Read it with `loadAnchors(file)` (heads) or `loadAnchorFile(file)` (`{ started, startedAt, checkedAt, newestAt, heads, unreviewed, acceptedCommits, acceptedDuplicates }`), never by hand; older files are read and get the new fields on the next write. `reason` when not ok: `UNPUBLISHED` (work not yet on the remote, including with `push: false`); `NO_ANCHORS_FILE` (custody never started, or the file is missing, blank or emptied, but the store has records); `CHECK_FAILED`; `UNANCHORED_STREAM` (a stream the anchors don't know whose first record is older than the newest anchored record or `newest_at`, beyond clock tolerance: its anchor was lost; a stream whose only records are within the tolerance of the newest anchored one can't be told apart from a new stream); `CHECK_FAILED` also comes back with `commits` (full ids) when publishing or fetching hit a commit that breaks the history rules, for a person to review (see `acceptHistory`); `LOCK_LOST` (the run was paused so long that its lock on the anchors file was taken over; nothing was written). For the two custody reasons, restore the file, or pass `initialize: true` to start custody from the current state on purpose; never pass it automatically. Once custody has started, `initialize` re-adopts streams but still adds clock and late-publication warnings to `unreviewed`; it does not forgive a stream that is shorter than, or different from, its anchor. After a real loss (records truly gone, or a data repository restored from a backup), keep the old anchors file as evidence, move it aside, and start custody again with `initialize: true`. A check on a store opened `offline: true` fetches nothing, so it leaves `checked_at` as it was, and `checked_at` never moves back (a check whose clock is behind keeps the later time). A file that has heads but no `checked_at` gives a `no_check_time` warning: records published late since the last check can't be flagged. Carry the **whole** anchors file between runs (for example as a workflow artifact or a cache entry), not just `anchors()`. If a run's closing check fails (network, lock), the next run's opening check compares against the previous successful check, so late landings in between are judged against that older time and may go unflagged: the runner should record a failed closing check as a gap in the run summary. A stream re-adopted with `initialize: true` is judged for late publication against `newest_at`, so re-adopting doesn't flood `unreviewed` with its whole history. After a person has checked an unanchored stream, `acknowledgeStreams: ['name']` accepts just that stream. A deployment that starts custody on an empty store needs no `initialize` later. **Anchors always move to what was checked** (anchoring freezes records against removal; it doesn't approve them). Clock warnings on records past the previous anchors, and records published late (`late_publish`: dated more than the tolerance before the previous `checked_at`, which did not see them), are added to `unreviewed`, kept in the file and returned on every run until a person looks and passes them in `acknowledge: [{ stream, seq }]` or `[{ stream, through: seq }]`. Show `unreviewed` in run summaries, `integrity doctor`, the dashboard and the weekly report. A record dated in the future that is anchored doesn't raise `newest_at`; otherwise a writer whose clock ran far ahead could make later new streams look old (`acknowledgeStreams` covers the rest). |
| `acceptHistory(file, { commits, duplicates, reason }) -> { accepted_commits, accepted_duplicates }` | For a person, never automatic. When a commit on the data repository breaks the history rules (say an edit in the GitHub web editor, then reverted, or a hand-made record), syncs refuse it (`IntegrityViolation` with `details.commits`, full ids) and checks fail. After reviewing it, a person records the commit ids and a reason in the anchors file; a record that reuses a request ID also needs `duplicates: [{ stream, seq }]` (it can't be removed without breaking the chain, so it stays, reported as an `accepted_duplicate` warning; the earlier record keeps the request ID). Open the store with the commits (`openStore({ type: 'git', ..., acceptCommits: await loadAcceptedCommits(file) })`; `checkAndAdvanceAnchors` also passes the file's list to the store), and syncs pass those commits while `verifyAll` lists their problems as `accepted_history` warnings. Content is still checked at the tip. Custody must have started, except on a new deployment whose very first check already fails: then pass `startCustody: true`, which starts custody with no anchors so the next check anchors every stream. |
| `putBlob(value) -> fp`, `putBlobBytes(textOrBytes) -> fp` | Content-addressed storage for raw responses; idempotent. `fp` is the SHA-256 of the stored bytes (`putBlob` stores canonical JSON, so `fp === fingerprint(value)`). |
| `getBlob(fp)`, `getBlobText(fp)`, `getBlobBytes(fp)`, `hasBlob(fp)`, `listBlobs()` | Read back, verified against the fingerprint. `null` if absent. |
| `beginRestore() -> { importRecord(record) }` | Restore exported records exactly, in seq order (records with clock warnings are restored as they are and stay warnings): `importRecord` returns `'created'` or `'exists'` (identical record already there, so restoring twice is a no-op). On git each imported record is its own commit and push, so restoring thousands of records takes a while (minutes per thousand, the same per record at any length); run it once, offline from the daily runs. Only streams that were empty when the restore began can receive new records; formats must be registered and request IDs unique. |
| `flush()`, `sync()`, `unpublished()` | Git only: publish pending commits; pull outside changes; count local commits not yet on the remote, whatever the push setting (0 elsewhere). |

**Layout on disk** (local files and the data repository are identical):

```
integrity.config.json
streams/<stream>/<shard>/<seq8>.json     one record per file, canonical JSON + newline
blobs/sha256/<2 hex>/<64 hex>.gz         gzipped raw content
```

**Concurrency.** A record's path depends only on its stream and seq, and files are created exclusively (temp file, then `link`), so two writers can never both write seq N and no half-written file is ever visible. With the git backend each append is a commit that is pushed before `append` returns; a rejected push is rebased, and if the other writer took the same path the commit is dropped and the store retries on the fresh state. Arm A and Arm B can therefore write at the same time without a workflow concurrency group.

**What the chain can and cannot prove.** The chain shows any change to a record that has a successor, any gap and any misplaced copy. It cannot by itself show that the newest records were removed or re-sealed, because nothing follows them. Three things cover that: anchors kept outside the store (`verifyAll({ anchors })`), the git history check (every stored file added once and never changed, merges included), and branch protection that blocks force-pushes on the data repository. A git checkout also refuses, on every sync, incoming commits that rewrite history, change, delete or rename stored files, or merge: it fetches into a quarantine ref and stops writing (`IntegrityViolation`) instead of using them. On a fresh clone (as in GitHub Actions) only the history check and anchors apply, so scheduled runs must check out with full history (`fetch-depth: 0`) and pass the previous anchors in. The clock is the writer's own: records dated well before the previous record or in the future are flagged, but a writer can still date a record anywhere between the newest record and now. A record dated before an anchor check that didn't see it is flagged `late_publish` by the next check, so publishing hours after the reference time shows up as long as checks run in between (each scheduled run checks). The git commit time is set by the same writer, so it is not independent evidence; GitHub's push events and Actions run logs are the outside record of when a run wrote. Likewise `writer` is what the writer says it is: anyone with write access to the data repository can claim any writer.

**How git writes work.** Each record is one serialized step in the checkout: create the file exclusively, commit, push. The record must chain to the committed copy of the record before it, and a committed record is never written over (if its file is missing from the working tree, it is restored from the commit). Every commit, incoming or outgoing, must follow the same rules: under `streams/` and `blobs/` only valid records (sealed, canonical, at their own path, chained to the committed record before them) and blobs (content matching the name) may be added, each once; nothing stored is changed or deleted, except that a stray file (neither a record nor a blob) may be deleted again; no merges touch them; no attribute files. Local commits are checked before every push, so a hand-made commit can't be published by the store, and after a push the store confirms the remote holds exactly the record it wrote. A failed commit removes the file again (only if it is still the uncommitted file this write made). A record file left uncommitted by a crash is removed on the next sync, or as soon as another process takes over the crashed writer's lock (it was never published, so the retry rebuilds it); only that trace is removed (one file per stream, at the next seq), and any other uncommitted record files are refused (`UNCOMMITTED_RECORDS`) rather than deleted. At sync, committed files deleted from the working tree are restored, committed files are compared with the commit byte for byte (git's stat cache and assume-unchanged/skip-worktree flags are not trusted; such flags are cleared), and changed ones are refused (`WORKING_TREE_MODIFIED`). An interrupted rebase or cherry-pick is aborted, and git's own lock files a killed command abandoned are removed (see below). Rebases carry uncommitted edits to other files along (autostash). When two writers saved the same blob with different gzip bytes, the remote's copy is kept (blobs are written with a fixed gzip header so this is rare). **Leftover unpublished records are never published later.** The backend remembers which unpublished record commits this process made for the write in progress; any other unpublished record commit in the checkout (left by a crash after the commit, a failed withdrawal, or a `push: false` dry run on the same checkout) is withdrawn before the next write or push and at every sync (blob commits are kept), so a record is never published hours later with an old `written_at`. The write then rebuilds on fresh state, and a retry with the same `requestId` writes it fresh. Local commits that break the rules are reported (`IntegrityViolation`) for a person to look at, never quietly withdrawn; the message says how to remove them (`git reset --keep refs/integrity/checked`). Never accept local commits: accepting would publish them. Git's own lock files (`index.lock` and the like) left by a killed git command are cleared once they have sat unchanged for 5 s (on a lock takeover, or when a git step fails because of one; the write then retries) or 30 s (at sync). Long path lists are passed to git in batches, and paths are never quoted. Byte-for-byte comparison of the working tree reuses earlier results for files whose inode, size, mtime and ctime are unchanged (a cache in `.git/integrity/`), so syncs stay fast as the store grows; any edit moves ctime, so it is rehashed. The cache lives in the checkout and could be forged, so `verifyAll` (and so every anchor check) never uses it and always rehashes everything. With `offline: true`, opening and reading change nothing, and writes are refused (`VALIDATION`). **Records are published promptly or rebuilt.** A record not yet published 2 minutes after its `written_at` (retries, a slow or stalled network, a paused process or a sleeping laptop) is withdrawn and rebuilt with a fresh time instead of being pushed late; a push already under way when that limit passes can still land, up to the network timeout later (2 minutes by default), and the next anchor check flags anything later than that as `late_publish`. There is no hard upper bound on when a push lands: a stalled server (or a slow pre-receive hook) can finish a push after the client gave up and reported that the record may or may not have reached the remote; a retry then returns the record with `created: false` and its original `written_at`. Such a record is flagged `late_publish` by the first anchor check that ran before it landed, which is why every scheduled run checks at its start and end. Git runs in the C locale, with `GIT_DIR` and similar variables cleared, so its messages are read correctly anywhere. Paths under `streams/` and `blobs/`, and attribute files, are plain ASCII and never need quoting (no quotes, backslashes or control characters, and no two paths that differ only in letter case; refused as `CASE_VARIANT`); other files in the data repository (a README, reports) may have any name; everything under `streams/` and `blobs/` is a plain file (links, submodule entries and executables are refused as `BAD_ADDITION`, and `verifyAll` reports any already in history as `bad_mode` or `symlink`, without stopping syncs, so the commit that removes them can still be fetched; an executable record or blob is still compared byte for byte; a `bad_mode` in a commit a person accepted is an `accepted_history` warning; never delete a record to fix its mode, change the mode back in a new commit and accept the bad one); OS junk files are allowed only inside real stream, shard and blob folders. A push that loses a race rebases; if the other writer took the same path, the unpushed record commits are dropped and rebuilt on the fresh state. A push that fails for any other reason (permissions, branch protection, a rebase that fails for a reason other than a record race; an unfamiliar refusal is retried twice first) withdraws the unpublished record and then fails with git's message, so no later write can publish it late; retrying with the same `requestId` writes it fresh. When the network stays down, the store first checks whether the push landed anyway (only the reply lost); if it can't tell, it withdraws the record locally and says the record may or may not have reached the remote: retry with the same `requestId`, which returns it if it did and writes it if it didn't. Writing and pushing (including `flush`) are refused unless the checkout is on the configured branch. Git runs with line-ending conversion, hooks, commit signing and global attribute files turned off whatever the machine's config says, and the data repository may not contain `.gitattributes` or `.gitmodules` (incoming commits that add them are refused). Fetches are checked against the last state this checkout checked (`refs/integrity/checked`), so a fetch by another tool can't slip changes past the check. Blobs a crash left uncommitted (untracked or staged) are verified and committed at the next sync. With `push: false`, records are committed locally and are withdrawn by the next pushing write or sync on that checkout (and a later `sync()` may drop them if the remote moved on); that mode is for dry runs, ideally on a separate clone. A retry of a `push: false` write with the same `requestId` returns `created: false` once the record is committed locally (it is never on the remote in that mode). Blobs are committed with the next record or on `flush()`. All writers on one checkout share one lock (`.git/integrity.lock`, also across processes; the holder refreshes it every 5 s; a lock whose process is gone, or that a waiter has watched go unrefreshed for 60 s on its own monotonic clock, is taken over by exactly one waiter (waiters always wait at least 1.5 times that long before giving up); every removal moves the file aside and checks its token first; a holder that loses its lock stops before its next git step; containers sharing a checkout need distinct host names; known Low: a holder paused past the takeover time learns it lost the lock only at its next check, so one of its git steps can overlap the new holder's; the commit rules and the post-push confirmation still refuse any result that breaks the store), so writes on a checkout are one at a time; writers on separate clones run in parallel and settle races through the push. In Actions, set `timeout-minutes` on every job that writes (a stalled push can otherwise hang until GitHub's 6-hour limit), check out the branch by name (`ref: main`) with `fetch-depth: 0`, keep `persist-credentials` on (the default) so the store can push, and pass `author`. Reading with `offline: true` works on a read-only copy. The files backend ignores its own temp files (`.tmp-*`) from interrupted writes. The store needs a filesystem with hard links. Builders run while the checkout is locked: keep them fast, and never open a second store on the same checkout from inside one. Rules are rerun against the builder's own stream after a lost race, not against other streams.

**Cost.** Each append reads only the newest record and the newest shard, so in a running process its cost stays nearly flat as a stream grows (a few ms on local files, measured up to 6,000 records). On git, each append also fetches, checks the new commits and pushes: about 0.25 s at 100 records and 0.45 s at 20,000 records in one stream (measured). The check that request IDs are not reused keeps an index per stream in `.git/integrity/request-ids/`; the first write from a fresh clone builds it (about 4.5 s at 20,000 records), later writes only add to it. The index is a speed-up, not evidence: it is checked against the stream's newest record, every hit is confirmed against the stored record, and an index that doesn't match is rebuilt, so a wrong or edited index can cost time but never refuses an honest write or lets a reused request ID through. `.git/integrity/` (indexes, caches, rescued blobs) can be deleted at any time when no writer is running. A lost race reloads only the newest records. The first load in a new process reads the whole stream (about 1 to 4 s for 3,000 to 10,000 records), as does a full `verifyChain`. On a fresh git clone the first sync hashes every stored file once (about 10 s per 60,000 files; later syncs reuse the results), and `verifyAll` reads all history (about 20 s at 60,000 files); run it once per run, not per write.

**Request IDs and file names.** The roadmap says a request ID "sets the file name". Here the file name is set by the seq (so two writers can't both take a position), and the request ID is the record's idempotency key, looked up in the stream. The effect the roadmap asks for is the same: a retry returns the saved record instead of adding a duplicate.

**Streams used by the core:** `ledger` (forecasts, amendments, settlements, disputes, closures, plans, runs, settings) and `inspector` (observations, captures).

### Calendars

```js
import { plainCalendar, makeTradingCalendar } from './core/shared/index.js';
```

Every calendar has: `name`, `timezone`, `isTradingDay(date)`, `closeTime(date) -> Date`, `sessionDate(instant) -> date`, `nextTradingDay(date)`, `prevTradingDay(date)`, `addTradingDays(date, n)`, `horizonEnd(referenceTime, n) -> { date, end }` (close of the n-th trading day after the reference session), `tradingDaysBetween(a, b)`.

`plainCalendar({ timezone, closeTime })` is the built-in default. `makeTradingCalendar({ name, timezone, closeTime, earlyCloseTime, holidays, earlyCloses, coverage })` builds an exchange calendar from a holiday list. `coverage` is `[firstDate, lastDate]`; outside it the calendar throws instead of guessing. Inputs are checked when the calendar is built (times as `HH:MM`, a real time zone, early closes on weekdays and before the normal close, no date both a holiday and an early close). Instants passed to `sessionDate` and `horizonEnd` must be Dates or ISO times with a zone; a bare date is refused as ambiguous.

### Config

`integrity.config.json` at the store root. `loadConfig(dir)` returns defaults overlaid with the file, validated; `resolveConfig(partial)` does the same from an object. Unknown settings are refused (typos don't pass silently). `configWarnings(config) -> [{ key, message }]` lists valid settings that are probably a mistake (today: arms that forbid exactly the same tools, the default, so the experiment compares nothing); `integrity doctor`, the dashboard and run summaries show them. `arms` and `instruments` replace the defaults as a whole when present. The file is the starting point; changes made through the tools are saved as `ledger.settings` records, and the ledger (next PR) treats those records as the authority and reports drift between them and the file. The file sits outside `streams/` and `blobs/`, so the store's history check does not cover it: anyone with push access can edit it. That is why the records, not the file, are the authority, and every run record carries the fingerprint of the settings it used.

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
    "B": { "label": "Arm B (web search only)", "forbidden_tools": ["*mingstreet*"] }
  },
  "paused": null
}
```

### Session helpers

`normalizeTools(tools)` sorts and normalizes `[{ name, source }]`; `toolsFingerprint(tools)`; `instructionsFingerprint(text)`; `toolMatches(tool, patterns)`: names and patterns are compared by their letters and digits only (case, accents, lookalike letters from other scripts such as Cyrillic `і`, invisible characters, spaces and punctuation are ignored, so `Ming Street` and `ming_street` match `*mingstreet*`); a pattern must contain a letter or digit; a pattern is a name or a glob where `*` stands for any run of characters (`mingstreet__*`, `*mingstreet*`), matched against the tool's name and its source, or `{ source }` for an exact source. Arm B's patterns should be broad (`*mingstreet*`), since MCP clients prefix tool names differently. Two tools with the same name from different sources are both kept.

**Canonical JSON numbers.** `parseStrict` refuses numbers that don't fit a double (`1e400`) and integers beyond 2^53 that it couldn't keep exactly; use strings for such values.

## 2. Decision Ledger (`core/ledger/index.js`) (draft)

```js
const ledger = createLedger({ store, calendar, config, clock, captures /* optional: inspector */,
                              writer /* optional default: { kind: 'run' | 'system' | 'person', id, run_id } */ });
```

**Writing.** Every write takes `{ requestId, author }` and returns `{ record, created }`. `author` defaults to the `writer` given to `createLedger`; a per-call `author` overrides it. Every write also has a preview, `ledger.prepare.<name>(input, ctx)`, that returns the exact body that would be saved and writes nothing (the dashboard shows it before confirming).

| Call | Record | Notes |
|---|---|---|
| `startRun({ runId, arm, model, instructions, tools, capUsd, trigger, details })` | `ledger.run` | The session record. `tools` = `[{ name, source }]`. `details` (plain JSON, up to 64 KB) is stored as-is; the runner sends `tools_sha256`, `tool_definitions_blob`, `deadline`, `capture_id`. |
| `finishRun(runId, { status, spendUsd, error, details })` | `ledger.run_end` | `details` as above; the runner sends `models_served`, `requests`, `forecasts`, `missing`, `excluded`, `projection_misses`, `mode`. |
| `forRun(runId).commitForecast(input, { requestId })` | `ledger.forecast` v1 | Fills arm, run, author and save time from the run. A different `arm` in the input is rejected (`WRONG_ARM`). |
| `commitForecast(input, { requestId, author })` | `ledger.forecast` | An Owner's forecast (no arm). |
| `amendForecast({ forecastId, baseFingerprint, changes, reason })` | `ledger.forecast` vN | Rejected with `STALE_AMENDMENT` if `baseFingerprint` isn't the newest version. Only the original counts in results. |
| `dispute({ forecastId, reason, evidence, proposed_close })` | `ledger.dispute` | `proposed_close` (optional number) is the value the disputer believes is right. |
| `settleManual({ forecastId, value \| y, evidence, note })` | `ledger.settlement` | Also resolves an open dispute. |
| `close({ forecastId, reason })` | `ledger.closure` | Closed without a result. |
| `settleAuto({ outcomeSource, now }) -> { settled[], corrected[], waiting[], discrepancies[] }` | `ledger.settlement` | Settles every due forecast it can; a missing price leaves it waiting. Automatic corrections are written only until the close of the `correction_window_trading_days`-th trading day after the horizon (default 5); later differences come back in `discrepancies[]` (`{ forecast_id, outcome_id, stored, now, code }`) and are never written. A value the source marks `adjusted: true` never corrects an unadjusted settlement. `waiting[]` items are `{ forecast_id, outcome_id, subject, date, code, detail }`, with the outcome source's `code` passed through (`NOT_FINAL`, `NO_BAR_YET`, `CLOSED_DAY` are normal; `SOURCE_ERROR`, `ASOF_NO_TIME`, `TOO_OLD`, `BAD_BAR` are problems; none given becomes `UNKNOWN`). A different value later becomes a correction (new record, old kept, marked revised). |
| `rejectDispute({ disputeId, reason, evidence })` | `ledger.dispute_resolution` v1 `{ dispute_id, forecast_id, outcome: 'rejected', reason, evidence }` | Closes the dispute and keeps the current settlement: no new settlement, no `REVISED` label, the held score counts again. Errors: `NOT_FOUND`, `ALREADY_RESOLVED`, `REASON_REQUIRED`. `settleManual` on a disputed forecast also writes a resolution (`outcome: 'settled'`), so every dispute ends in exactly one resolution. |
| `markReviewed({ target, kind, note })` | `ledger.review` v1 | A write-once note on an attention item; `target` is a run, forecast or outcome ID, `kind` one of `run_failed`, `conflict`, `late`, `failed_obs`, `contaminated`, `unknown`. `target` is free text up to 500 characters. A retry with the same `requestId` returns the saved one with `created: false`; a new call for a (target, kind) that already has a review is rejected with `ALREADY_REVIEWED`. |
| `savePlan(plan)` | `ledger.plan` | The experiment plan, versioned. |
| `changeSettings({ changes, reason })` | `ledger.settings` | Who changed what, when. `effectiveSettings() -> { settings, drift: [{ key, file, records }], source: 'records' \| 'file' }`: the config file overlaid with these records (pause included); `drift` lists keys where the file and the records disagree, and `source` is `'file'` when no settings records exist yet. The runner reads its pause, caps and instruments from `settings`. |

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
    option: { right: 'call' | 'put', strike: 600, expiry: '2026-12-11', entry_price: 2.40, bid: 2.35, ask: 2.45, multiplier: 100,
              multiplier_source, chain_as_of, entry_stale, entry_missing }   // the last four optional
  },
  reasoning: '...',
  data_used: [
    { kind: 'tool', tool: 'mingstreet__get_stock', args: {...}, response_fingerprint: 'sha256:...', live: false,
      cited: [{ path: 'price', value: 600.10 }] },
    { kind: 'tool', tool: 'mingstreet__get_stock', args: {...}, response_fingerprint: null, error: 'fetch failed', live: false },
    { kind: 'web', url: 'https://...', read_at: '2026-12-07T15:16:00Z' }
  ]
}
```

Every write's preview (`prepare.<name>`) returns `{ body }`; `prepare.settleManual` also returns `current_settlement` and `scores: { before, after }` (each `{ brier, move_error, option_result, counted }`), and dispute and resolution previews do the same.

`data_used` tool entries may have `response_fingerprint: null` only for a call that failed with nothing to fingerprint; such an entry needs a non-empty `error` (up to 500 characters) and may not have `cited` values. `data_used` web entries: `{ kind: 'web', url, read_at }`, or for a search `{ kind: 'web', via: 'search', query, read_at }` without a url (a url is required when `via` is `'fetch'` or absent).

**Reading.**

| Call | Returns |
|---|---|
| `listForecasts({ arm, subject, status, referenceDate, from, to })` | `ForecastView[]` |
| `getForecast(forecastId)` | `ForecastView`: `{ forecast_id, original, versions[], latest, arm, run, status, labels[], settlement, settlements[], disputes[], scores }`. `status` is `open`, `waiting`, `settled`, `disputed` or `closed`; `waiting_reason` says why when it is `waiting` (null otherwise); a closure keeps its own `closure.reason`. `labels` include `LATE`, `ARM_CONTAMINATED`, `AMENDED`, `AMENDED_LATE`, `REVISED`. Labels are derived from stored facts every time, never stored. |
| `dueList(now)` | Forecasts past their horizon without a result. |
| `runs({ from, to })` | Rows `{ run_id, arm, date, trigger, model, cap_usd, started_at, ended_at, status: 'running' \| 'finished' \| 'failed', spend_usd, error, details_start, details_end, forecast_count }`; `ended_at` and `spend_usd` are null while a run has no end record (count it at its full cap). `trigger` is exactly what was passed to `startRun` (for example `{ kind, mode, workflow_run }`), so callers can leave dry runs out of spend and open-run checks. |
| `currentPlan()` | The newest plan version. |
| `summary({ from, to, now })` | `{ diff: { mean, ci95, pairs, days, needed }, byArm, counts: { total, open, settled, waiting, disputed, late, contaminated, closed }, warnings[], attention[] }`; each attention item carries `reviewed: { note, at, author } \| null`. |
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
| `saveCapture({ captureId, referenceTime, items })` | The reference capture both arms cite: `inspector.capture` with one entry per instrument, `{ subject, price, quote_as_of, source_as_of, missing[] }` (`missing` names fields the source didn't give), plus blob references to chains and bars. An item may pass its option chain inline as `chain: { as_of, expiry, calls[], puts[] }`; `saveCapture` stores it as a blob and the record keeps `chain_blob` (the blob's fingerprint) instead, so the record stays small. Passing `chain_blob` directly also works. Dry runs use capture IDs starting `dry-` and only on the `test-ledger` branch. |
| `getCapture(id, { chains })`, `latestCapture({ at, chains })` | With `chains: true`, each item's `chain_blob` is read back and returned as `chain`. A capture keeps each target's `as_of` as the source described it (for chains, the chain's own as-of time), and returns `written_at` (store time) and `observed_at` (when the source was called). The Mingstreet observer requests the option chain at `expiryForHorizon()` from `adapters/mingstreet/benchmarks.js`. |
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
