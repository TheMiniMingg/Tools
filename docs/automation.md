# Daily forecasting automation

How the scheduled parts of the Integrity Tools run: the two forecasting arms, the reference capture, settlement, the observer, the weekly report, the spending caps and the 20-day pilot. Code: `runner/`, `adapters/mingstreet/` and `.github/workflows/`. Roadmap sections 05, 09, 14 and 16.

## What runs when

All times are New York time. GitHub's scheduler works in UTC without daylight saving, so every slot is listed for summer and winter and `runner/gate.js` keeps the one that matches today (it reads the cron that fired, so a late start still maps to the right slot).

| Workflow | When | What it does | Secrets it can read |
|---|---|---|---|
| Daily forecasts (`forecast.yml`) | Trading days, starts 09:58, captures at 10:15 | Reference capture, then Arm A and Arm B in parallel | Capture and Arm A: `mingstreet` environment. Arm B: Anthropic key and data token only |
| Settle forecasts (`settle.yml`) | Trading days, 17:07, retried 18:37 | Settles every due forecast from Mingstreet's daily closes; on live days, fails if either arm has no run record today | `mingstreet` environment |
| Observe Mingstreet (`observe.yml`) | Trading days, 09:40, 12:40, 15:40, 16:40 | Routine Inspector observations | `mingstreet` environment |
| Weekly report (`weekly-report.yml`) | Mondays, 07:03 | Writes `reports/latest.md` and `reports/weekly/<date>.md` in the data repository, with the pilot checks while a pilot is set | Data token only |

Each run's page on GitHub shows a summary: how many forecasts were saved, missing, late or contaminated, and spend against the cap. Live and test runs (real instruments) show counts only and upload no result file; dry runs, with made-up instruments, also list each forecast and keep the result file as a run artifact. Text from the model or a web page is escaped there, and keys are removed from every error before it is shown or stored. The weekly report's run page shows only a pointer; the report itself, like the forecasts, stays in the private data repository. A failed run fails its job, and GitHub emails a failure notice. GitHub sends it to the person who last changed that workflow's schedule (or re-enabled it), and only if their Actions notifications are on, so both Owners should check their notification settings and know who last touched each schedule.

**Settings.** The instrument list, reference time, horizon, commit window, caps, freshness limits and pause live in the data repository's `integrity.config.json`; a change made through the tools is also saved as a ledger settings record, which the ledger treats as the authority. Every job reads the effective settings (the file overlaid with those records, through `ledger.effectiveSettings()` once the core ledger is in place; until then the file alone). `runner/config/instruments.json` is only the starting list used while that file names no instruments (the run summary says so). `runner/config/mingstreet.json` holds only how the runner uses the model: model, effort, tool limits and each arm's tools. The reference time is tied to the 09:58 schedule, so changing it also needs the cron lines changed.

## The forecasting runs

1. **Capture.** At 10:15 (it waits until then, and gives up if it starts more than 3 minutes late) the capture job calls the core observer (`adapters/mingstreet/observe.js --slot reference`), which saves one reference capture for every instrument: the live quote (the reference price), the option chain at the nearest expiry on or after the horizon, and 252 daily bars. Both arms cite this capture. An arm refuses a capture saved more than 5 minutes after the reference time, or one with no saved time, and fails with "no reference capture"; the observer should ask for the chain at `expiryForHorizon()` (`adapters/mingstreet/benchmarks.js`), because the options benchmark uses only the nearest expiry on or after the horizon.
2. **Arms.** The arm jobs start at 09:58 alongside the capture, get ready, and poll the data repository for the reference capture, so they start within about a minute of it. They never start the model before the reference time. Each arm is one Claude conversation over Anthropic's Messages API (`runner/run-arm.js`, loop in `runner/lib/forecast-run.js`). Both get the same model, effort, shared instructions (`runner/prompts/shared.md`), instrument list, reference prices and horizon. They differ only in their research tools:
   - **Arm A**: Mingstreet's read-only research tools on an allow-list (`arms.A.mingstreet_tools.allow` in `runner/config/mingstreet.json`), offered as `mingstreet__<tool>`. A tool Mingstreet adds later isn't offered until it is added there. Left out on purpose: `get_feature` and `fetch` (open-ended page reads), the Owner's journal, the Owner's own book (`get_book_exposure`, `evaluate_position`, `stress_book`, `whats_changed_for_me`) so the Owner's positions never enter a forecast's reasoning, `get_track_record`, `get_house_view` and `get_event_desk` (Mingstreet's own calls and results), trade instructions, running costs, site settings and sports. `get_event_risk` runs only with `symbols` naming today's instruments and nothing else (`require_args`), because with no symbols it returns the Owner's open book. `get_top_picks` is offered, but its `owner_controls` field is hidden from the model (`hide_fields`); the saved response keeps it. `get_odds_reactions` won't run with `view: alerts` (alerts on open Top Picks trades). If Mingstreet stops offering `get_live_quotes`, `get_option_chain` or `get_price_history`, Arm A fails rather than forecast without them. A model without a price in `runner/config/pricing.json` doesn't run. The runner executes only the tools it offered, whatever name the model sends; at most 6 research calls run per turn (commits don't count), inputs are limited to 2,000 characters, and the model sees at most 30,000 characters of a response, with a marker when cut. Every response is saved verbatim as a blob and its fingerprint is attached to the forecasts. An Arm A run that forecasts with no working Mingstreet call (or fewer than half working) ends as "degraded", a failure, and one whose responses couldn't be saved ends as `failed_evidence`.
   - **Arm B**: Anthropic's web search and web fetch, with `mingstreet.app` blocked and dynamic filtering off (`allowed_callers: ["direct"]`), at most 1 search and 2 fetches (6,000 tokens each) per request. The searches it ran and the pages it saw are attached to each forecast with the time they were read; a citation of a page URL is attached to that page.
3. **Commit.** The model's only way to save is the runner's `commit_forecast` tool. The runner checks it (CALL needs p ≥ 0.5, PUT needs p ≤ 0.5, one forecast per instrument, also within one turn), fills in the reference capture, the option entry price from the capture (with the chain's own time, the contract multiplier, and `entry_stale` when the chain is older than the freshness limit, which is usual because Mingstreet's chains come from its last site build), and the data used, and writes it through the ledger with the request ID `arm-<a|b>:<date>:<subject>`. The core sets the arm, run and save time; a retry or a same-day rerun returns the saved record instead of a second one.
4. **Time.** The deadline is the reference time plus the commit window: 10:30. The task message names it. A research request must finish by 10:25, and the commit turn must finish 15 seconds plus 3 seconds a forecast before 10:30, so the forecasts it makes can be written in time; if one times out or fails for a passing reason, the run goes straight to the commit turn with the time left. Five minutes before it (10:25), at 70% of the spending cap, or when the budget left covers only one more research turn and a commit turn, the model is told to stop researching and commit what is left; for Arm B that note also removes the web tools (a mid-conversation tool removal, beta `mid-conversation-tool-changes-2026-07-01`), so the commit turn is one model call (if a web call the model asked for is still waiting to run, the tools are removed on the next request instead, because the API needs them to run it). After the wrap-up, Arm A's research calls aren't run either. No request or Mingstreet call runs past the deadline (each one's timeout is the time left), and a commit after it is refused. A commit that started in time but reached the ledger after the deadline makes the run `late_saves`, a failure. A run that starts within 3 minutes of the deadline is recorded as `skipped_late`, a failure. Instruments with no reference price in the capture, or whose quote is older than `freshness_seconds.quote` (60 s) at the reference time, aren't forecast (they could never settle fairly); the run lists them and ends `incomplete`, a failure, because the pilot counts that day as missed.

**Keeping the arms apart.** The Arm B job has no Mingstreet key at all: it doesn't use the `mingstreet` environment where `MCP_OWNER_KEY` lives, `run-arm.js` refuses to start Arm B if that variable is set, and a test checks the workflow file. Before any request, the runner checks the offered tools against each arm's forbidden list (built in: Arm B never gets a Mingstreet tool, Arm A never gets web search or fetch; `arms.<X>.forbidden_tools` in `integrity.config.json` adds to it) and fails with `failed_config` on a match. Each run records its tool list with sources, so an Arm B run that ever lists a Mingstreet tool has its forecasts labelled ARM_CONTAMINATED. The runs only write, so neither can read the other's forecasts. Text in tool results and web pages can't change another forecast, because the only tool saves the run's own new forecast.

## Spending caps

`integrity.config.json` sets $2 a run and $4 a trading day (`caps.run_usd`, `caps.day_usd`; roadmap proposal, to be adjusted after the pilot), separate from Mingstreet's own AI budget. The code won't go above $5 a run or $10 a day whatever the file says. Each arm gets at most half the day cap, so a rerun of one arm can never use the other's budget.

Before every request the runner works out the most that request could bill and sends it only if that fits under the cap, less 5%, trimming the output allowance to what is left:
- every input token is priced at the cache-write rate; a cache read is never counted on, because prompt caching is best-effort;
- the input size: for Arm A, Anthropic's own count (the free token-counting endpoint) plus 2%, or if counting fails the last billed input plus what was added since in bytes, which no tokenizer exceeds; for Arm B (the counting endpoint refuses requests that carry server tools), the last billed input, which already includes every search and fetch result, plus its output, plus what the runner added since;
- a request can make several model calls (Arm B: one per allowed search or fetch, plus one); each may use the whole output allowance (8,000 tokens at most for Arm B's research requests), and each re-reads everything before it, the earlier calls' output and every search or fetch result included, at its maximum size (fetch: 6,000 tokens; search: `assumed_search_result_tokens`, 20,000);
- while research is still allowed, every request also keeps back the worst case of one commit turn afterwards, so a run can afford to commit;
- an unknown model is priced at the dearest price in `runner/config/pricing.json`; US-only inference is booked at 1.1 times.

**Where the cap is not absolute (Arm B).** Anthropic runs web search and fetch inside one request, and the model can keep going after a failed search or after its allowance is used up (the server answers "max uses exceeded" and samples the model again), up to the server's own loop limit. So one Arm B request can make more model calls than the runner priced; at the server's loop limit one request could cost about $3 to $5 more than projected, though extra calls after a failed search are usually short. When that happens the runner sees it in the response (more billed calls or web uses than projected, or a cost above the projection; the billed-call count is used when Anthropic reports it), stops all research for the run, drops the turn if it came back paused, and goes to the commit turn without web tools. That commit turn may go up to $1 past the run cap (`overrun_commit_allowance_usd`, never past the $5 ceiling), so the money already spent still produces the day's forecasts. The monthly spend limit on the Anthropic Console workspace that holds this key (setup step 3) is the absolute ceiling. Arm A has no such gap: its tools run in the runner, one model call per request.

Spend is booked from each response's usage, counting every attempt Anthropic reports; usage that can't be read is booked at the projection. A request that times out, loses its connection or returns a body that can't be read is booked at its projected worst case. If less than a useful reply is affordable, the run is told to commit, and stops with "Stopped at the spending cap" if even that can't be afforded.

What this costs in research: priced this way, an Arm B research request costs up to about $1.40 at the start of a run, so on a $2 cap Arm B gets about one search request before it must commit. Arm A gets more turns. Real bills are far below the worst case; the test-mode days show the real figures. Anthropic's `max_uses` counts per turn, and the runner's requests continue one turn until a nudge, so Arm B has about 1 search and 2 fetches for the run.

The day cap counts every run that started that day on the same branch (live runs on `main`, test runs on `test-ledger`), and a run with a start record but no end (killed, crashed) counts at its full cap, so a rerun can't spend it again. Runs that never sent a request (paused, day cap used up, started too late, no capture) are recorded with a $0 cap, so the day shows why. Test runs are blocked while `FORECAST_MODE` is `live`, and a live run by hand is refused until `FORECAST_MODE` is `live`. A rerun of an arm that already committed every instrument ends as "nothing to do" before any budget check.

Model: `claude-opus-5-5` at medium effort, with adaptive thinking and prompt caching. Anthropic's server-side refusal fallback is off on purpose: a fallback would answer some requests (and, because routing is sticky, the rest of that run) with a different model, which would make the arms' results not comparable. A refusal ends the run as "The model declined the task", a failure. Every run records the models that actually served it.

## Modes and rollout

Scheduled runs do nothing until the repository variable `FORECAST_MODE` is set. The steps follow roadmap section 16; each is switched on by a variable, and switching off is clearing it or disabling the workflow.

| Step | How to switch it on | What happens |
|---|---|---|
| 1. Observer alone | `OBSERVER_ENABLED` = `true` | Routine observations start, so evidence exists from day one |
| 2. Dry runs | `FORECAST_MODE` = `dry` | Made-up instruments, a scripted model, no Mingstreet or Anthropic calls, no cost; records go to the data repository's `test-ledger` branch and settle from made-up closes |
| 3. Test runs | `FORECAST_MODE` = `test` | Real model and services on the real instrument list, records on `test-ledger`; costs up to $4 a day |
| 4. Live (the pilot) | `TOOLS_REF` = a release tag, `FORECAST_MODE` = `live` and `PILOT_START` = first pilot day | Records go to `main`; the weekly report adds the pilot checks |

Any step can also be run by hand from the Actions tab (Run workflow), choosing the mode. For a test or dry run by hand, "when: now" sets the reference time three minutes ahead, so it can run at any hour; "today_10_15" uses the real reference time and only works inside the 10:15 to 10:30 window. A test run by hand is refused while `FORECAST_MODE` is `live`.

Other variables: `TOOLS_REF` pins the release the jobs run; live mode refuses to run without it (a full release tag such as `v1.0.0`, or a full commit SHA; short tags like `v1` usually move and aren't accepted), and once `FORECAST_MODE` is `live` the observer refuses to run without it too. The pin covers the scripts the jobs run, not the workflow files themselves, which GitHub always reads from the default branch: protect `main` (setup step 1b) so the workflows, including which jobs get the Mingstreet key, change only through reviewed pull requests.

In test mode every job reads `integrity.config.json` from the `test-ledger` branch, which was copied from `main` when that branch was made; a pause or cap change on `main` doesn't reach test runs. Pause test runs by clearing `FORECAST_MODE`. `DATA_REPO` overrides the data repository, `MINGSTREET_MCP_URL` overrides the endpoint.

Steps 1, 3 and 4 need the core's observer (`adapters/mingstreet/observe.js`), ledger and inspector, which the core thread is building; until they land, those jobs fail loudly at the capture or when opening the ledger.

## Setup checklist

1. Create the private data repository `TheMiniMingg/Mingstreet-Tools-data` with a README (so it has a `main` branch), and protect `main` against force-pushes and deletion.
1b. In this (tools) repository: keep it private (GitHub turns scheduled workflows off in public repositories after 60 days without a commit), protect `main` so changes go through pull requests with the CI check, and add a tag ruleset for `v*` that blocks updates and deletions (so a pinned release can't be moved).
   Actions minutes: on a trading day the forecast jobs run about 85 minutes in all (the arms wait from 09:58 to 10:30), plus about 15 for settle and observe, so roughly 2,100 minutes a month, a little over the 2,000 a private repository gets free on GitHub's Free plan.
2. Mingstreet's Vercel environment: set `MCP_OWNER_KEY` to a random value of 32 or more characters (`openssl rand -hex 32`). An Owner with access to Mingstreet's Vercel project does this once.
3. In this repository's settings:
   - Actions secret `ANTHROPIC_API_KEY`: a key in its own Anthropic Console workspace with a monthly spend limit (for example $100), as the outside stop behind the runner's caps. Paste it without spaces or line breaks; the runner refuses a malformed key without showing it.
   - Actions secret `DATA_REPO_TOKEN`: a fine-grained token with Contents read and write on the data repository only.
   - Environment `mingstreet` with the secret `MCP_OWNER_KEY` (the same value as step 2), with deployment branches limited to `main` and release tags (`v*`), so a workflow run from another branch can't get the key. Only the capture, Arm A, settle and observe jobs use this environment.
   - In the Anthropic Console workspace, leave the inference location at the default (global); US-only inference costs 1.1 times as much (the runner books it, but it uses up the cap faster).
4. In the data repository's `integrity.config.json`, set the arms' forbidden tools so the ledger labels a contaminated run even if the runner's own check were bypassed:
   `"arms": { "A": { "label": "Arm A (Mingstreet MCP)", "forbidden_tools": ["web_search", "web_fetch"] }, "B": { "label": "Arm B (web search only)", "forbidden_tools": ["*mingstreet*", { "source": "mingstreet" }] } }`
   (a full example is in `runner/config/integrity.config.example.json`).
5. Run "Daily forecasts" by hand in dry mode, then "Settle forecasts" in dry mode, and check the summaries. A dry settle on the same day finds nothing due (the forecasts' horizon is the next trading day's close); run it again the next trading day after 17:00.

## The 20-day pilot

**Purpose** (roadmap section 09). Run both arms live for 20 trading days to prove the pipeline is reliable and to measure the spread of Brier score differences, which sets the main experiment's sample size.

**Start.** Needs the Owner's go-ahead, because it spends money daily and writes to the live ledger. Before starting: the observer has run for at least a few days; at least one test-mode day completed for both arms and settled; the day's spend was within the caps. Then set `PILOT_START` to the first pilot trading day and `FORECAST_MODE` to `live`.

**Pass criteria**, checked automatically in every weekly report during the pilot (`runner/lib/pilot.js`). A day counts only after its 10:30 deadline, so a Monday report doesn't count that Monday as missed:

| Check | Target |
|---|---|
| Forecasts settled on time (by the next trading day's close + 3 hours, and never before that day's 18:37 settle run + 20 minutes, which matters on early-close days; the same-day 17:07 and 18:37 runs normally do it). A forecast still inside its limit isn't counted yet. | at least 95% |
| Every unsettled forecast explained (waiting reason, dispute or closure) | all |
| Both runs saved every instrument within the commit window | at least 19 of the 20 days |

The observer's own pilot runs alongside it for four weeks: at least 99% of scheduled observations saved and every Arm A forecast linked to its responses (the core's coverage report).

**After the pilot.** If it passed, use the pilot's matched-pair score differences to set the sample size (the roadmap's starting estimate is 196 pairs for a 0.03 difference at a standard deviation of 0.15, before allowing for same-day correlation), save the experiment plan as a ledger entry, and start the main experiment. The roadmap's decision point applies: continue only if the Ledger proved useful; otherwise keep only the observer.

**Open choice for the Owner:** whether forecasts saved by a run that then fails (stopped at the cap, the deadline, or degraded) count. They stay in the ledger either way; the run's status is on its record and the weekly report shows it.

## Tamper check

Before writing, each arm job and the settle job check the data repository against the anchors saved by the previous job (`checkAndAdvanceAnchors`, docs/INTERFACES.md), then move them forward. The anchors live in this repository's Actions cache, outside the data repository, one set per branch. A failed check ends the run as "the data repository didn't match the anchors", a failure. If the cache has no anchors (first run, or GitHub evicted it after 7 days unused), custody starts again from the current state and the run summary says so.

## Settlement

The settle job reads each due forecast's close from Mingstreet's daily bars (`adapters/mingstreet/outcome.js`). A close counts only when the bars' `as_of` is at least 10 minutes after that day's close (Mingstreet's post-close build has landed around 16:11). A later different value becomes a correction only within the core ledger's correction window (5 trading days after the horizon); after that it is listed as a discrepancy for a person to dispute, never applied. The job fails when Mingstreet refuses the key, when a forecast waits for a data problem rather than "not final yet" (the source failed, which counts only at the 18:37 run since that run retries the 17:07 one, the bars carry no time of day, or the date is older than the 60 bars it reads), when a forecast is past its on-time limit, and on live days that aren't paused when either arm has no run record today (GitHub can drop a scheduled run; this is how that shows up). The weekly report also lists any trading day in its week where an arm never started.

To stop forecasting but keep settling what is already open, set `paused` in `integrity.config.json`; clearing `FORECAST_MODE` stops settlement too.

## Known limits

- GitHub's scheduler can start jobs late at busy times. The forecast workflow starts at 09:58 to absorb this; the capture fails if it can't start by 10:18, and an arm start after about 10:27 is recorded as skipped_late. GitHub can also drop a scheduled run; the settle job's check reports it the same day.
- The market holiday table covers 2025 to 2028. The gate and the weekly report warn 60 days before it ends; after that, scheduled runs fail rather than guess.
- GitHub Actions are pinned by version tag, not by commit SHA. A tag could be moved by the action's owner; pinning SHAs is a small follow-up.
- Arm B blocks `mingstreet.app` and its subdomains. Any other address that serves the same site (such as a Vercel preview address) is not blocked; none is published.
- Mingstreet's option chains and daily bars come from its last scheduled site build, not live; the capture records their `as_of`.
- Mingstreet's daily bars follow Yahoo's adjustment for splits and dividends, while the reference price is a live, unadjusted quote. A split after a forecast settles changes its past closes; corrections to settled forecasts are the core ledger's policy, and the core team has been asked to stop automatic corrections after the on-time limit.
- The pilot's "every instrument" check uses today's instrument list for every pilot day, so change the list only between pilots.
- The runner's timestamps, fingerprints and the data repository's history show records weren't changed later; they don't prove timing to an outsider (roadmap section 08).
