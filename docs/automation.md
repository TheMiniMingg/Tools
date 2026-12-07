# Daily forecasting automation

How the scheduled parts of the Integrity Tools run: the two forecasting arms, the reference capture, settlement, the observer, the weekly report, the spending caps and the 20-day pilot. Code: `runner/`, `adapters/mingstreet/` and `.github/workflows/`. Roadmap sections 05, 09, 14 and 16.

## What runs when

All times are New York time. GitHub's scheduler works in UTC without daylight saving, so every slot is listed for summer and winter and `runner/gate.js` keeps the one that matches today (it reads the cron that fired, so a late start still maps to the right slot).

| Workflow | When | What it does | Secrets it can read |
|---|---|---|---|
| Daily forecasts (`forecast.yml`) | Trading days, starts 09:58, captures at 10:15 | Reference capture, then Arm A and Arm B in parallel | Capture and Arm A: `mingstreet` environment. Arm B: Anthropic key and data token only |
| Settle forecasts (`settle.yml`) | Trading days, 17:07 | Settles every due forecast from Mingstreet's daily closes | `mingstreet` environment |
| Observe Mingstreet (`observe.yml`) | Trading days, 09:40, 12:40, 15:40, 16:40 | Routine Inspector observations | `mingstreet` environment |
| Weekly report (`weekly-report.yml`) | Mondays, 07:03 | Writes `reports/latest.md` and `reports/weekly/<date>.md` in the data repository, with the pilot checks while a pilot is set | Data token only |

Each run's page on GitHub shows a summary: forecasts saved, missing, late or contaminated ones, and spend against the cap. A failed run fails its job, and GitHub emails the repository owner.

## The forecasting runs

1. **Capture.** At 10:15 the capture job calls the core observer (`adapters/mingstreet/observe.js --slot reference`), which saves one reference capture for every instrument: the live quote (the reference price), the option chain at the nearest expiry on or after the horizon, and 252 daily bars. Both arms cite this capture.
2. **Arms.** Each arm is one Claude conversation over Anthropic's Messages API (`runner/run-arm.js`, loop in `runner/lib/forecast-run.js`). Both get the same model, effort, shared instructions (`runner/prompts/shared.md`), instrument list, reference prices and horizon. They differ only in their research tools:
   - **Arm A**: Mingstreet's read-only MCP tools, offered as `mingstreet__<tool>` (sports tools and a few that don't bear on forecasting are left out; see `runner/config/mingstreet.json`). Every response is saved verbatim as a blob and its fingerprint is attached to the forecasts.
   - **Arm B**: Anthropic's web search and web fetch, with `mingstreet.app` blocked. The searches it ran and the pages it saw are attached to each forecast with the time they were read.
3. **Commit.** The model's only way to save is the runner's `commit_forecast` tool. The runner checks it (CALL needs p ≥ 0.5, PUT needs p ≤ 0.5, one forecast per instrument), fills in the reference capture, the option entry price from the capture, and the data used, and writes it through the ledger with the request ID `arm-<a|b>:<date>:<subject>`. The core sets the arm, run and save time; a retry or a same-day rerun returns the saved record instead of a second one.
4. **Limits.** After 10 minutes, or 70% of the spending cap, the model is told to stop researching and commit what is left. Forecasts saved more than 15 minutes after the reference time are labelled LATE by the core and left out of matched pairs. The run stops for good at 25 minutes.

**Keeping the arms apart.** The Arm B job has no Mingstreet key at all: it doesn't use the `mingstreet` environment where `MCP_OWNER_KEY` lives, `run-arm.js` refuses to start Arm B if that variable is set, and a test checks the workflow file. Each run records its tool list with sources, so an Arm B run that ever lists a Mingstreet tool has its forecasts labelled ARM_CONTAMINATED. The runs only write, so neither can read the other's forecasts. Text in tool results and web pages can't change another forecast, because the only tool saves the run's own new forecast.

## Spending caps

`runner/config/mingstreet.json` sets $2 a run and $4 a trading day (roadmap proposal, to be adjusted after the pilot), separate from Mingstreet's own AI budget. Before every request the runner projects its cost from the request size (earlier turns read from the prompt cache, new content written to it, the web searches it may run) and trims the request's output allowance to what is left, holding back 5% of the cap for the difference between projected and billed usage. If less than a useful reply is affordable, the run stops with "Stopped at the spending cap". Spend is booked from each response's own usage figures (`runner/config/pricing.json`) and saved on the run record. A run also gets only what is left of the day's cap after earlier runs that day.

Model: `claude-opus-5-5` at medium effort, with adaptive thinking and prompt caching. Anthropic's server-side refusal fallback is on: if the model declines, the API retries on its fallback model and the run records which model actually served each request (shown in the summary). Set `refusal_fallback` to `null` to turn it off.

## Modes and rollout

Scheduled runs do nothing until the repository variable `FORECAST_MODE` is set. The steps follow roadmap section 16; each is switched on by a variable, and switching off is clearing it or disabling the workflow.

| Step | How to switch it on | What happens |
|---|---|---|
| 1. Observer alone | `OBSERVER_ENABLED` = `true` | Routine observations start, so evidence exists from day one |
| 2. Dry runs | `FORECAST_MODE` = `dry` | Made-up instruments, a scripted model, no Mingstreet or Anthropic calls, no cost; records go to the data repository's `test-ledger` branch and settle from made-up closes |
| 3. Test runs | `FORECAST_MODE` = `test` | Real model and services on the real instrument list, records on `test-ledger`; costs up to $4 a day |
| 4. Live (the pilot) | `FORECAST_MODE` = `live` and `PILOT_START` = first pilot day | Records go to `main`; the weekly report adds the pilot checks |

Any step can also be run by hand from the Actions tab (Run workflow), choosing the mode.

Other variables: `TOOLS_REF` pins the release the scheduled jobs run (a tag such as `v1.0.0`; the roadmap requires a pinned release once live), `DATA_REPO` overrides the data repository, `MINGSTREET_MCP_URL` overrides the endpoint.

## Setup checklist

1. Create the private data repository `TheMiniMingg/Mingstreet-Tools-data` with a README (so it has a `main` branch), and protect `main` against force-pushes and deletion.
2. Mingstreet's Vercel environment: set `MCP_OWNER_KEY` to a random value of 32 or more characters (`openssl rand -hex 32`). An Owner with access to Mingstreet's Vercel project does this once.
3. In this repository's settings:
   - Actions secret `ANTHROPIC_API_KEY`: ideally a separate key with its own spend limit in the Anthropic Console, as a second stop behind the runner's caps.
   - Actions secret `DATA_REPO_TOKEN`: a fine-grained token with Contents read and write on the data repository only.
   - Environment `mingstreet` with the secret `MCP_OWNER_KEY` (the same value as step 2). Only the capture, Arm A, settle and observe jobs use this environment.
4. Run "Daily forecasts" by hand in dry mode, then "Settle forecasts" in dry mode, and check the summaries.

## The 20-day pilot

**Purpose** (roadmap section 09). Run both arms live for 20 trading days to prove the pipeline is reliable and to measure the spread of Brier score differences, which sets the main experiment's sample size.

**Start.** Needs the Owner's go-ahead, because it spends money daily and writes to the live ledger. Before starting: the observer has run for at least a few days; at least one test-mode day completed for both arms and settled; the day's spend was within the caps. Then set `PILOT_START` to the first pilot trading day and `FORECAST_MODE` to `live`.

**Pass criteria**, checked automatically in every weekly report during the pilot (`runner/lib/pilot.js`):

| Check | Target |
|---|---|
| Forecasts settled on time (within a day of the horizon close) | at least 95% |
| Every unsettled forecast explained (waiting reason, dispute or closure) | all |
| Both runs saved every instrument within the commit window | at least 19 of the 20 days |

The observer's own pilot runs alongside it for four weeks: at least 99% of scheduled observations saved and every Arm A forecast linked to its responses (the core's coverage report).

**After the pilot.** If it passed, use the pilot's matched-pair score differences to set the sample size (the roadmap's starting estimate is 196 pairs for a 0.03 difference at a standard deviation of 0.15, before allowing for same-day correlation), save the experiment plan as a ledger entry, and start the main experiment. The roadmap's decision point applies: continue only if the Ledger proved useful; otherwise keep only the observer.

## Known limits

- GitHub's scheduler can start jobs late at busy times. The forecast workflow starts at 09:58 and waits until 10:15 to absorb this; a start more than about 10 minutes after 10:15 risks LATE forecasts, which the reports show.
- Mingstreet's option chains and daily bars come from its last scheduled site build, not live; the capture records their `as_of`.
- The runner's timestamps, fingerprints and the data repository's history show records weren't changed later; they don't prove timing to an outsider (roadmap section 08).
