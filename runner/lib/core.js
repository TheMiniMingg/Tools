// runner/lib/core.js: the runner's view of the core library (docs/INTERFACES.md).
// Everything the runner, settle and report jobs need from the store, ledger
// and inspector goes through here, so an interface change touches one file.

import { openStore, loadConfig } from "../../core/shared/index.js";

export async function openCore({ dataDir, git = false, branch, calendar, writer, clock }) {
  const store = await openStore(
    git
      ? { type: "git", dir: dataDir, push: true, ...(branch ? { branch } : {}), author: { name: "mingstreet-tools runner", email: "runner@mingstreet-tools.invalid" } }
      : { type: "files", dir: dataDir },
  );
  const config = await loadConfig(dataDir);
  const { createLedger } = await import("../../core/ledger/index.js");
  const { createInspector } = await import("../../core/inspector/index.js");
  const inspector = createInspector({ store, clock, config });
  const ledger = createLedger({ store, calendar, config, clock, captures: inspector, writer });

  return {
    store,
    ledger,
    inspector,
    config,

    normalizeCapture(cap) {
      return normalizeCapture(cap, store);
    },

    settings() {
      return config;
    },

    // Dollars spent by every run that started on this New York date.
    async spentOn(date) {
      const runs = await ledger.runs({ from: date, to: date });
      return runs.reduce((sum, r) => sum + (Number(r.spend_usd ?? r.end?.spend_usd ?? r.spendUsd) || 0), 0);
    },

    // The reference capture taken for this reference time, with chains and
    // bars resolved from their blobs, as { capture_id, reference_time,
    // instruments: { SYM: { price, chain, bars } } }; null if none.
    async referenceCapture(referenceTime) {
      const cap = await inspector.latestCapture({ at: new Date(Date.parse(referenceTime) + 10 * 60_000).toISOString() });
      if (!cap || cap.reference_time !== referenceTime) return null;
      const full = (await inspector.getCapture(cap.capture_id)) || cap;
      return normalizeCapture(full, store);
    },

    async subjectsForecast({ date, arm }) {
      const list = await ledger.listForecasts({ referenceDate: date, arm });
      return [...new Set(list.map((f) => f.original?.body?.subject ?? f.subject ?? f.latest?.subject).filter(Boolean))];
    },

    async close() {
      await store.flush?.();
    },
  };
}

async function normalizeCapture(cap, store) {
  const instruments = {};
  const src = cap.instruments || cap.items || cap.prices || {};
  for (const [sym, v] of Object.entries(src)) {
    const item = typeof v === "number" ? { price: v } : v || {};
    instruments[sym] = {
      price: item.price ?? item.reference_price ?? null,
      chain: await resolve(item.chain ?? item.chain_blob, store),
      bars: await resolve(item.bars ?? item.bars_blob, store),
    };
  }
  if (cap.chains) for (const [sym, c] of Object.entries(cap.chains)) instruments[sym] = { ...(instruments[sym] || {}), chain: await resolve(c, store) };
  return { capture_id: cap.capture_id, reference_time: cap.reference_time, instruments };
}

// A blob reference ('sha256:...') becomes its JSON; tool envelopes become
// their `results`.
async function resolve(v, store) {
  if (v == null) return null;
  let val = v;
  if (typeof v === "string" && v.startsWith("sha256:")) {
    val = await store.getBlob(v);
    if (val == null) {
      const text = await store.getBlobText?.(v);
      try {
        val = text ? JSON.parse(text) : null;
      } catch {
        val = null;
      }
    }
  }
  if (val && val.result && !val.results) val = val.result.structuredContent || val.result; // JSON-RPC body
  if (val && val.results && !val.calls && !val.bars) return val.results;
  return val;
}
