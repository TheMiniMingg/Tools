import { CAP_CEILING } from "./caps.js";
// runner/lib/core.js: the runner's view of the core library (docs/INTERFACES.md).
// Everything the runner, settle and report jobs need from the store, ledger
// and inspector goes through here, so an interface change touches one file.

import { openStore, loadConfig, checkAndAdvanceAnchors } from "../../core/shared/index.js";
import { access } from "node:fs/promises";

// offline (git only): read the checkout as it is, never fetch or push (the
// weekly report, which still gets the git history checks).
// The tamper check with every option the runner passes (exported so tests
// can run it on a real store; a dropped option once made a recovery step a
// no-op).
export async function checkCustody(store, file, { minGeneration, initialize = false, acknowledge, acknowledgeStreams, resetCheckTime, dropAttempts } = {}) {
  const exists = await access(file).then(() => true, () => false);
  const r = await checkAndAdvanceAnchors(store, file, {
    initialize,
    ...(minGeneration ? { minGeneration } : {}),
    ...(acknowledge?.length ? { acknowledge } : {}),
    ...(acknowledgeStreams?.length ? { acknowledgeStreams } : {}),
    ...(resetCheckTime === true ? { resetCheckTime: true } : {}),
    ...(dropAttempts === true ? { dropAttempts: true } : {}),
  });
  return { ...r, initialized: !exists && r.ok };
}

export async function openCore({ dataDir, git = false, offline = false, branch, calendar, writer, clock }) {
  const gitOpts = {
    type: "git",
    dir: dataDir,
    push: !offline,
    offline,
    ...(branch ? { branch, createBranch: !offline && branch !== "main" } : {}),
    author: { name: "mingstreet-tools runner", email: "runner@mingstreet-tools.invalid" },
  };
  let store;
  let openError = null;
  if (!git) store = await openStore({ type: "files", dir: dataDir });
  else {
    try {
      store = await openStore(gitOpts);
    } catch (err) {
      // A fetch the store refused (a rewound or rewritten remote) throws
      // here, before any tamper check could record it as a refused-check
      // attempt. Open without fetching instead: the job's tamper check
      // fetches, is refused, and records the attempt on the custody branch
      // (docs/INTERFACES.md: anchor checks open with sync: false).
      if (offline) throw err;
      openError = err;
      store = await openStore({ ...gitOpts, sync: false });
    }
  }
  // Every append result this process got, in order: a job that fails
  // partway (settleAuto throwing after some settlements) can still receipt
  // the records it did write.
  const appendLog = [];
  const rawAppend = store.append.bind(store);
  store.append = async (...a) => {
    const r = await rawAppend(...a);
    appendLog.push(r);
    return r;
  };
  const fileConfig = await loadConfig(dataDir);
  const { createLedger } = await import("../../core/ledger/index.js");
  const { createInspector } = await import("../../core/inspector/index.js");
  // Mingstreet's live tools and its describe(), so a live value is never
  // VERIFIED and a partial response never ABSENT (docs/INTERFACES.md, 3).
  const { LIVE_TOOLS, describeMingstreet } = await import("../../adapters/mingstreet/observer-targets.js");
  const inspector = createInspector({ store, clock, config: fileConfig, liveTools: LIVE_TOOLS, describe: describeMingstreet });
  const ledger = createLedger({ store, calendar, config: fileConfig, clock, captures: inspector, writer });
  // The ledger's settings records (a pause or cap change made through the
  // tools) overlay the file; they are the authority (docs/INTERFACES.md).
  let config = fileConfig;
  let settingsDrift = [];
  if (typeof ledger.effectiveSettings === "function") {
    const eff = await ledger.effectiveSettings();
    // { settings, drift[], source } (docs/INTERFACES.md).
    config = eff?.settings ?? eff?.config ?? fileConfig;
    settingsDrift = Array.isArray(eff?.drift) ? eff.drift : [];
  }

  return {
    store,
    appendLog,
    // Why the store was opened without fetching, if it was (the tamper check
    // then fetches and records the refusal).
    openError: openError ? String(openError?.message || openError) : null,
    ledger,
    inspector,
    config,

    normalizeCapture(cap) {
      return normalizeCapture(cap, store);
    },

    settings() {
      return config;
    },

    // Where integrity.config.json and the ledger's settings records disagree.
    settingsDrift() {
      return settingsDrift;
    },

    // Tamper check (docs/INTERFACES.md): verify every stream against the
    // anchors kept outside the data repository, then move them forward.
    // Never initializes: a missing file fails with NO_ANCHORS_FILE unless the
    // data repository is empty (runner/lib/custody.js).
    // acknowledge / acknowledgeStreams / resetCheckTime / dropAttempts come only from a
    // person (runner/custody.js).
    async custody(file, options = {}) {
      return checkCustody(store, file, options);
    },

    // Another run of this arm on this date that has a start record, no end
    // record, and started after `sinceMs`: still running, most likely.
    async openRunOf(date, arm, sinceMs, ownRunId) {
      return findOpenRun((await ledger.runs({ from: date, to: date })).filter((r) => r.trigger?.mode !== "dry"), arm, sinceMs, ownRunId);
    },

    async sync() {
      await store.sync?.();
    },

    // Dollars spent by every run that started on this New York date. A run
    // with a start record and no end record (killed, crashed, or still
    // running) counts at its full cap, so a rerun can't spend it again.
    // With `arm`, only that arm's runs. An open Arm B run also counts its
    // overrun allowance (`openExtraUsd`), which its commit turn may spend.
    async spentOn(date, { arm, openExtraUsd = 0 } = {}) {
      const runs = await ledger.runs({ from: date, to: date });
      // Dry runs (scripted model, no cost) never count.
      return runs.filter((r) => (!arm || r.arm === arm) && r.trigger?.mode !== "dry").reduce((sum, r) => sum + runSpend(r, { openExtraUsd }), 0);
    },

    // Poll the store until the reference capture appears, or give up at
    // `until` (ms since epoch). Returns the capture or null.
    async waitForCapture(referenceTime, { until, pollMs = 15_000, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
      for (;;) {
        await store.sync?.();
        const cap = await this.referenceCapture(referenceTime);
        if (cap) return cap;
        if (now() + pollMs > until) return null;
        await sleep(pollMs);
      }
    },

    // The reference capture taken for this reference time, with chains and
    // bars resolved from their blobs, as { capture_id, reference_time,
    // instruments: { SYM: { price, chain, bars } } }; null if none.
    async referenceCapture(referenceTime) {
      const cap = await inspector.latestCapture({ at: new Date(Date.parse(referenceTime) + 10 * 60_000).toISOString() });
      if (!cap || Date.parse(cap.reference_time) !== Date.parse(referenceTime)) return null;
      const full = (await inspector.getCapture(cap.capture_id)) || cap;
      return normalizeCapture(full, store);
    },

    // Exactly the capture record the capture job saved (stream inspector,
    // `seq`, with this fingerprint), waiting for it to arrive until `until`.
    // Returns { capture } or { error }. Another record with the same capture
    // ID or time doesn't matter: only this one is read.
    async captureRecord({ seq, fingerprint, captureId, referenceTime, until = 0, pollMs = 15_000, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
      for (;;) {
        await store.sync?.();
        const rec = await store.get("inspector", seq).catch(() => null);
        if (rec) {
          if (rec.fingerprint !== fingerprint) return { error: `inspector#${seq} is not the capture the capture job saved (its fingerprint differs)` };
          const b = rec.body || {};
          if (rec.format !== "inspector.capture") return { error: `inspector#${seq} is not a capture` };
          if (String(b.capture_id ?? b.captureId) !== captureId) return { error: `inspector#${seq} has capture ID ${String(b.capture_id ?? b.captureId).slice(0, 80)}, not ${captureId}` };
          if (Date.parse(b.reference_time ?? b.referenceTime ?? "") !== Date.parse(referenceTime)) return { error: `inspector#${seq} is for ${String(b.reference_time ?? b.referenceTime).slice(0, 40)}, not ${referenceTime}` };
          return { capture: await normalizeCapture({ ...b, capture_id: captureId, reference_time: referenceTime, written_at: rec.written_at }, store) };
        }
        if (now() + pollMs > until) return { error: `the capture the capture job saved (inspector#${seq}) isn't in the data repository` };
        await sleep(pollMs);
      }
    },

    async subjectsForecast({ date, arm }) {
      const list = await ledger.listForecasts({ referenceDate: date, arm });
      return [...new Set(list.map((f) => f.original?.body?.subject ?? f.subject ?? f.latest?.subject).filter(Boolean))];
    },

    // This arm's forecasts for the day, split by whether they came from this
    // workflow run (any attempt: a "Re-run failed jobs" keeps the run ID) or
    // from anywhere else. Only this workflow run's own are adopted; anything
    // else was not written by this run and is an alarm, not "already done".
    async forecastsByOrigin({ date, arm, workflowRun }) {
      const list = await ledger.listForecasts({ referenceDate: date, arm });
      const runs = new Map((await ledger.runs({ from: date, to: date })).map((r) => [r.run_id, r]));
      const own = [];
      const foreign = [];
      for (const f of list) {
        const subject = f.original?.body?.subject ?? f.subject ?? f.latest?.subject;
        if (!subject) continue;
        const runIdOf = typeof f.run === "string" ? f.run : f.run?.run_id ?? null;
        const run = runIdOf ? runs.get(runIdOf) : null;
        const wr = run?.trigger?.workflow_run ?? null;
        (run && String(wr ?? "") === String(workflowRun ?? "") ? own : foreign).push({ subject, run_id: runIdOf, workflow_run: wr, fingerprint: f.original?.fingerprint ?? null });
      }
      // ownRecords: this workflow run's forecasts with their fingerprints (a
      // rerun checks an earlier attempt's were receipted).
      return { own: [...new Set(own.map((x) => x.subject))], ownRecords: own, foreign };
    },

    async close() {
      await store.flush?.();
    },
  };
}

export async function normalizeCapture(cap, store) {
  const instruments = {};
  const raw = cap.instruments || cap.items || cap.prices || {};
  // A list of items ({ subject, price, quote_as_of, ... }, as saveCapture
  // takes them) or a map keyed by subject.
  const src = Array.isArray(raw) ? Object.fromEntries(raw.filter((v) => v && typeof v.subject === "string").map((v) => [v.subject, v])) : raw;
  for (const [sym, v] of Object.entries(src)) {
    const item = typeof v === "number" ? { price: v } : v || {};
    instruments[sym] = {
      price: item.price ?? item.reference_price ?? null,
      // The quote's own time (Mingstreet's get_live_quotes calls it
      // quoteAsOf). Never the response's as_of, which is when it was fetched.
      price_as_of: item.price_as_of ?? item.quote_as_of ?? item.quoteAsOf ?? null,
      chain: await resolve(item.chain ?? item.chain_blob, store),
      bars: await resolve(item.bars ?? item.bars_blob, store),
    };
  }
  if (cap.chains) for (const [sym, c] of Object.entries(cap.chains)) instruments[sym] = { ...(instruments[sym] || {}), chain: await resolve(c, store) };
  // When the capture was saved: the record's written_at (or the inspector's
  // observed_at), so the arms can refuse a capture taken late.
  const savedAt = cap.written_at ?? cap.observed_at ?? cap.record?.written_at ?? null;
  return { capture_id: cap.capture_id, reference_time: cap.reference_time, saved_at: savedAt, instruments };
}

// One row of ledger.runs() (docs/INTERFACES.md section 2): status is
// 'running' while the run has no end record; then it counts at its cap.
export function findOpenRun(runs, arm, sinceMs, ownRunId) {
  return runs.find((r) => r.arm === arm && r.run_id !== ownRunId && !runEnded(r) && Date.parse(r.started_at ?? "") >= sinceMs) || null;
}

function runEnded(r) {
  return r.status ? r.status !== "running" : Boolean(r.end || r.ended_at);
}

export function runSpend(r, { openExtraUsd = 0 } = {}) {
  const ended = runEnded(r);
  const spent = Number(r.spend_usd ?? r.end?.spend_usd);
  const cap = Number(r.cap_usd) || 0;
  if (!ended) return cap + (r.arm === "B" && cap > 0 ? Math.max(0, Math.min(openExtraUsd, CAP_CEILING.run_usd - cap)) : 0);
  return Number.isFinite(spent) ? spent : cap;
}

// A blob reference ('sha256:...') becomes its JSON; tool envelopes become
// their `results`, keeping the envelope's as_of and the blob's fingerprint so
// the option entry and benchmarks can check how old a chain is.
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
  if (val && val.results && !val.calls && !val.bars) {
    const r = val.results;
    if (r && typeof r === "object" && !Array.isArray(r)) {
      return { ...r, as_of: r.as_of ?? val.as_of ?? null, ...(typeof v === "string" ? { source_fingerprint: v } : {}) };
    }
    return r;
  }
  return val;
}
