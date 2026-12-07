# Mingstreet Tools: Integrity Tools

Two general-purpose tools that make forecasts and data trustworthy:

- **Decision Ledger**: records forecasts before the outcome is known, in write-once records chained by fingerprint, and scores them fairly against a coin flip, history and the options market.
- **Point-in-Time Data Inspector**: proves what data a system showed at a given moment.

Mingstreet is the first project adapter (`adapters/mingstreet/`); nothing in `core/` knows about it.

## Layout

| Path | What |
|---|---|
| `core/shared/` | Canonical JSON (RFC 8785), fingerprints, the record envelope, the add-only chained store (memory, local files, git data repository), calendars, config |
| `core/ledger/` | Forecast records, settlement, scoring, benchmarks, report data, export and restore |
| `core/inspector/` | Observations, reference captures, the forecast-data checker, coverage |
| `cli/`, `dashboard/` | The `integrity` command and the local dashboard |
| `mcp/` | The local ledger MCP server |
| `adapters/mingstreet/` | Mingstreet's MCP client, US market calendar, outcome source, observer targets |
| `runner/` | The scheduled forecasting runs |
| `tests/` | Tests, on made-up data only |

## Use

Node 20 or later, no dependencies. `npm test` (or `node --test`) runs everything.

The interfaces every part builds on are in [docs/INTERFACES.md](docs/INTERFACES.md). The roadmap this implements is revision 3 of the Integrity Tools roadmap.
