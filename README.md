# Mingstreet Tools: Integrity Tools

Two general-purpose tools that make forecasts and data trustworthy:

- **Decision Ledger**: records forecasts before the outcome is known, in write-once records chained by fingerprint, and scores them fairly against a coin flip, history and the options market.
- **Point-in-Time Data Inspector**: proves what data a system showed at a given moment.

Mingstreet is the first project adapter (`adapters/mingstreet/`); nothing in `core/` knows about it.

## Layout

| Path | What | Status |
|---|---|---|
| `core/shared/` | Canonical JSON (RFC 8785), fingerprints, the record envelope, the add-only chained store (memory, local files, git data repository), calendars, config | In |
| `core/ledger/` | Forecast records, settlement, scoring, benchmarks, report data, export and restore | Report formatting and Explore are in; the ledger itself is coming |
| `core/inspector/` | Observations, reference captures, the forecast-data checker, coverage | Coming |
| `cli/`, `dashboard/` | The `integrity` command and the local dashboard | In, on demo data until the ledger lands |
| `mcp/` | The local ledger MCP server | Coming |
| `adapters/mingstreet/` | Mingstreet's MCP client, US market calendar, outcome source, observer targets | Coming |
| `runner/` | The scheduled forecasting runs | Coming |
| `tests/` | Tests, on made-up data only | In |

## Use

Node 20 or later, no dependencies. `npm test` (or `node --test`) runs everything.

Try the dashboard and the command line with made-up data:

```sh
node cli/integrity.js status --demo
node cli/integrity.js open --demo          # the dashboard, on this computer only
node cli/integrity.js --help
```

`npm link` (or `npm install -g .`) puts `integrity` on your path. `--demo <name>` picks a scenario (`main`, `complete`, `paused`, `chain`, …). Once the Decision Ledger is in, the same commands without `--demo` read the data repository.

The interfaces every part builds on are in [docs/INTERFACES.md](docs/INTERFACES.md); the data the dashboard and command line read is in [docs/UI-DATA.md](docs/UI-DATA.md). The roadmap this implements is revision 3 of the Integrity Tools roadmap.
