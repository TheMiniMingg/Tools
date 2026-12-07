# Mingstreet Tools: Integrity Tools

Two general-purpose tools that make forecasts and data trustworthy:

- **Decision Ledger**: records forecasts before the outcome is known, in write-once records chained by fingerprint, and scores them fairly against a coin flip, history and the options market.
- **Point-in-Time Data Inspector**: proves what data a system showed at a given moment.

Mingstreet is the first project adapter; the core knows nothing about it. See `docs/` for the design and interfaces (added with the shared library).

Node 20+, ES modules, no runtime dependencies, tested with `node --test`.
