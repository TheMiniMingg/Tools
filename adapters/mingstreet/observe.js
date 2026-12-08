#!/usr/bin/env node
// adapters/mingstreet/observe.js: the Inspector's Mingstreet observer.
//
//   node adapters/mingstreet/observe.js --data-dir data --slot routine|reference
//        [--git --branch main|test-ledger] [--at ISO] --instruments SPY,QQQ,...
//        [--horizon-days 1] [--run-id ID] [--out FILE] [--max-late-minutes 5]
//
// routine:   one observation per target in observer-targets.js; prints one JSON line
//            { run_id, observations, ok, partial, failed }.
// reference: observes quotes, chains and daily bars at the reference time --at, also the
//            chain at the first expiry on or after the horizon date, then saves the
//            reference capture both arms cite; prints one JSON line
//            { capture_id, seq, fingerprint, created } (--out appends the same line to FILE).
// Needs MCP_OWNER_KEY (and optionally MINGSTREET_MCP_URL). Rerunning the same slot
// (same --run-id, or the same GitHub run) creates nothing new.
//
// Exit codes: 0 saved; 1 failed (nothing for that step was saved); 2 usage.

import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { toIso, canonicalize } from '../../core/shared/index.js';
import { routineTargets, referenceTargets, quoteFor, expiryFor, mingstreetSource, describeMingstreet, LIVE_TOOLS } from './observer-targets.js';
import { SUBJECT_RE } from '../../core/inspector/formats.js';

export const WRITER = { kind: 'observer', id: 'mingstreet-observer' };
/** A source's time as UTC ISO, or null for anything that isn't a time with a zone. */
const iso = (v) => {
  try {
    return typeof v === 'string' ? toIso(v) : null;
  } catch {
    return null;
  }
};
// The arms refuse a capture saved more than 5 minutes after, or 2 minutes before, the reference time.
export const MAX_LATE_MINUTES = 5;
export const MAX_EARLY_MINUTES = 2;
const QUOTE_DRIFT_SECONDS = 300;

export function captureIdFor(referenceTime) {
  return `cap-${toIso(referenceTime)}`;
}

/** A value canonical JSON can store (no lone surrogates), or null. */
function storable(v) {
  try {
    canonicalize(v);
    return v;
  } catch {
    return null;
  }
}

/** Routine observations. Returns observe()'s result. */
export async function runRoutine({ inspector, client, instruments, runId, deadline, writer = WRITER }) {
  return inspector.observe({ source: mingstreetSource(client, { deadline }), targets: routineTargets(instruments), runId, writer, slot: 'routine' });
}

/**
 * The reference capture: observations first (every response kept), then one
 * capture record built from them. Returns { capture: saveCapture's result,
 * observations, warnings }.
 */
export async function runReference({ inspector, client, instruments, referenceTime, horizonDate, runId, deadline, writer = WRITER, maxLateMinutes = MAX_LATE_MINUTES, now = () => Date.now() }) {
  const ref = toIso(referenceTime);
  const id = runId || `ref-${ref}`;
  const captureId = captureIdFor(ref);
  // Already saved (a rerun of the job): that capture stands; nothing is called again.
  const saved = await inspector.getCapture(captureId);
  if (saved) {
    const rec = await inspector.captureRecord(saved.seq);
    return { capture: { record: rec, created: false, mismatch: null, foreign: rec.writer?.id !== writer.id || rec.writer?.kind !== writer.kind }, observations: [], warnings: saved.items.filter((it) => it.missing.length).map((it) => `${it.subject}: missing ${it.missing.join(', ')} (in the capture saved earlier)`) };
  }
  const lo = Date.parse(ref) - MAX_EARLY_MINUTES * 60_000;
  const hi = Date.parse(ref) + maxLateMinutes * 60_000;
  // A capture far from its reference time would describe another moment.
  const checkWindow = async (when, atMs = now()) => {
    const late = (atMs - Date.parse(ref)) / 60_000;
    if (late <= maxLateMinutes && late >= -MAX_EARLY_MINUTES) return;
    const why = late > 0 ? `it is ${Math.round(late)} minutes after the reference time ${ref}; a capture is saved within ${maxLateMinutes} minutes of it` : `it is ${Math.round(-late)} minutes before the reference time ${ref}; a capture is taken at most ${MAX_EARLY_MINUTES} minutes early`;
    // Recorded, so coverage shows the missed capture.
    await inspector.observe({ source: { name: 'mingstreet', call: async () => ({ status: 'failed', error: { code: late > 0 ? 'TOO_LATE' : 'TOO_EARLY', message: `${why} (${when})` } }) }, targets: [{ tool: 'reference_capture', args: {} }], runId: `${captureId}.${late > 0 ? 'late' : 'early'}`, writer, slot: 'reference' }).catch(() => {});
    const e = new Error(`${why}, so none is saved`);
    e.code = late > 0 ? 'TOO_LATE' : 'TOO_EARLY';
    throw e;
  };
  await checkWindow('before observing');
  // A run ID that already holds observations from another moment (reused on another day)
  // is refused before anything is called, so that run is left as it was.
  const ours = (o) => o.run_id === id || o.run_id.startsWith(`${id}.expiry.`);
  for (const o of (await inspector.listObservations({ slot: 'reference' })).filter((x) => ours(x) && x.status !== 'failed')) {
    const t = Date.parse(o.observed_at);
    if (!(t >= lo && t <= hi)) {
      const e = new Error(`run ${id} already holds an observation (inspector#${o.seq}) made at ${o.observed_at}, outside this capture's window around ${ref}; use a new --run-id`);
      e.code = 'OUTSIDE_WINDOW';
      throw e;
    }
  }
  const source = mingstreetSource(client, { deadline });
  // A rerun (the job run again) calls again whatever failed or came back partial (a quote
  // without a price, say), so an outage can be retried.
  const first = await inspector.observe({ source, targets: referenceTargets(instruments), runId: id, writer, slot: 'reference', retryFailed: 'partial' });
  const read = async (o) => (o ? inspector.readObservation(o.seq) : null);
  const byTool = (tool, subject) => first.observations.find((o) => o.tool === tool && o.subject === subject);
  const quoteObs = first.observations.filter((o) => o.tool === 'get_live_quotes');

  // The chain at the horizon's expiry, where the default one is another expiry. Each symbol
  // has its own run ID, so a rerun after a failure never shifts another symbol's place.
  // For a chain or bars: the newest attempt with usable data, else the newest that did not
  // fail, else the newest, so a retry that comes back worse never hides earlier data.
  const hasChain = (j) => Array.isArray(j?.results?.calls) && Array.isArray(j?.results?.puts);
  const hasBars = (j) => Array.isArray(j?.results?.bars) && j.results.bars.length > 0;
  const settled = async (o, usable) => {
    if (!o) return o;
    const all = (await inspector.listObservations({ runId: o.run_id, tool: o.tool, subject: o.subject })).filter((x) => x.index === o.index && x.status !== 'failed').sort((a, b) => b.seq - a.seq);
    for (const x of all) if (usable((await read(x))?.json)) return x;
    return all[0] ?? o;
  };
  const wanted = {};
  const second = { observations: [] };
  for (const s of instruments) {
    const c = await read(await settled(byTool('get_option_chain', s), (j) => Array.isArray(j?.results?.expirations)));
    const r = c?.json?.results;
    const exp = r ? expiryFor(r.expirations, horizonDate) : null;
    wanted[s] = exp;
    if (exp && r.expiry !== exp) {
      const o = await inspector.observe({ source, targets: [{ tool: 'get_option_chain', args: { ticker: s, expiry: exp }, subject: s, kind: 'chain' }], runId: `${id}.expiry.${s}`, writer, slot: 'reference', retryFailed: 'partial' });
      second.observations.push(...o.observations);
    }
  }

  // A response that arrived after the window describes a later moment: the capture is late.
  // (A call that failed late carries no data, so it doesn't make the capture late.)
  let latest = -Infinity;
  for (const o of [...first.observations, ...second.observations].filter((x) => x.status !== 'failed')) latest = Math.max(latest, Date.parse((await read(o))?.observation?.observed_at ?? '') || -Infinity);
  if (latest > hi) await checkWindow('a response arrived after the window', latest);
  // Every attempt of a quote call, newest first: a retry that came back worse never hides a price.
  const quoteAttempts = (await inspector.listObservations({ runId: id, tool: 'get_live_quotes' })).sort((a, b) => b.seq - a.seq);
  const sameTicker = (r, s) => typeof r?.ticker !== 'string' || r.ticker.toUpperCase() === s.toUpperCase();

  const warnings = [];
  const items = [];
  for (const s of instruments) {
    const missing = [];
    const observations = [];
    let price = null;
    let quoteAsOf = null;
    let sourceAsOf = null;
    // The quote call whose ticker list holds this symbol: its newest attempt with a price, else its newest.
    const mine = quoteAttempts.filter((o) => Array.isArray(o.args?.tickers) && o.args.tickers.includes(s));
    let chosen = null;
    for (const o of mine) {
      if (o.status === 'failed') continue;
      const q = quoteFor((await read(o))?.json, s);
      if (q && typeof q.spot === 'number' && Number.isFinite(q.spot) && q.spot > 0) {
        chosen = { o, q };
        break;
      }
      if (!chosen) chosen = { o, q };
    }
    if (!chosen && mine.length) chosen = { o: mine[0], q: null };
    if (chosen) observations.push({ seq: chosen.o.seq, fingerprint: chosen.o.fingerprint });
    const q = chosen?.q;
    if (q) {
      if (typeof q.spot === 'number' && Number.isFinite(q.spot) && q.spot > 0) price = q.spot;
      quoteAsOf = iso(q.quoteAsOf);
      sourceAsOf = iso((await read(chosen.o))?.json?.as_of);
    }
    if (!quoteAsOf) missing.push('quote_as_of');
    else if (Math.abs(Date.parse(quoteAsOf) - Date.parse(ref)) > QUOTE_DRIFT_SECONDS * 1000) warnings.push(`${s}: the quote is stamped ${quoteAsOf}, more than ${QUOTE_DRIFT_SECONDS / 60} minutes from the reference time`);
    if (price === null) missing.push('price');

    const chainObs = await settled(second.observations.find((o) => o.subject === s) || byTool('get_option_chain', s), hasChain);
    let chain = null;
    if (chainObs) {
      observations.push({ seq: chainObs.seq, fingerprint: chainObs.fingerprint });
      const c = await read(chainObs);
      const r = c?.json?.results;
      if (chainObs.status !== 'failed' && r && !sameTicker(r, s)) warnings.push(`${s}: the chain response is for ${r.ticker}, so it is left out`);
      else if (chainObs.status !== 'failed' && r && Array.isArray(r.calls) && Array.isArray(r.puts)) {
        if (!wanted[s] || r.expiry === wanted[s]) chain = storable({ ...r, as_of: iso(r.as_of) ?? iso(c.json.as_of) });
        else missing.push('chain_at_horizon');
      }
    }
    if (!chain && !missing.includes('chain_at_horizon')) missing.push('chain');
    if (!wanted[s] && chain) missing.push('chain_at_horizon');

    const barsObs = await settled(byTool('get_price_history', s), hasBars);
    let bars = null;
    if (barsObs) {
      observations.push({ seq: barsObs.seq, fingerprint: barsObs.fingerprint });
      const b = await read(barsObs);
      const r = b?.json?.results;
      if (barsObs.status !== 'failed' && r && !sameTicker(r, s)) warnings.push(`${s}: the price history is for ${r.ticker}, so it is left out`);
      else if (barsObs.status !== 'failed' && r && Array.isArray(r.bars) && r.bars.length) bars = storable({ ...r, as_of: iso(b.json.as_of) });
    }
    if (!bars) missing.push('bars');
    if (missing.length) warnings.push(`${s}: missing ${missing.join(', ')}`);
    items.push({ subject: s, price, quote_as_of: quoteAsOf, source_as_of: sourceAsOf, missing, ...(chain ? { chain } : {}), ...(bars ? { bars } : {}), observations: observations.slice(0, 20) });
  }
  // Without a single price the capture is useless to the arms; saving it would also lock the
  // day's capture ID to an empty one. Nothing is saved, so a rerun can try again.
  if (!items.some((it) => it.price !== null)) {
    const e = new Error(`no instrument got a price (${warnings.slice(0, 3).join('; ')}); no capture was saved, so the job can be run again`);
    e.code = 'NO_PRICES';
    throw e;
  }
  const observedAt = quoteObs.length ? (await read(quoteObs[0]))?.observation?.observed_at ?? null : null;
  await checkWindow('before saving');
  const capture = await inspector.saveCapture({ captureId, referenceTime: ref, items, observedAt, writer });
  return { capture, observations: [...first.observations, ...second.observations], warnings };
}

// ---- command line -------------------------------------------------------------

/** The Mingstreet client and calendar come with the automation code (adapters/mingstreet/). */
async function needModule(spec) {
  try {
    return await import(spec);
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      const e = new Error(`adapters/mingstreet/${spec.slice(2)} is missing; the observer needs the Mingstreet client and calendar from the automation code`);
      e.code = 'SETUP';
      throw e;
    }
    throw err;
  }
}

function parseArgs(argv) {
  const get = (k) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
  };
  return {
    dataDir: get('data-dir'),
    slot: get('slot'),
    git: argv.includes('--git'),
    branch: get('branch'),
    at: get('at'),
    instruments: get('instruments'),
    horizonDays: get('horizon-days'),
    runId: get('run-id'),
    out: get('out'),
    maxLate: get('max-late-minutes'),
  };
}

export function usageProblem(a) {
  if (!a.dataDir) return 'missing --data-dir';
  if (a.slot !== 'routine' && a.slot !== 'reference') return '--slot must be routine or reference';
  if (a.branch !== undefined && !a.git) return '--branch needs --git';
  if (a.slot === 'reference' && !a.at) return 'the reference slot needs --at (the reference time)';
  if (a.at !== undefined && (!/T.*(Z|[+-]\d\d:\d\d)$/.test(a.at) || !Number.isFinite(Date.parse(a.at)))) return '--at must be an ISO time with a zone';
  const list = String(a.instruments ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!list.length) return 'missing --instruments';
  if (list.length > 100) return 'at most 100 instruments';
  if (list.some((s) => !SUBJECT_RE.test(s))) return '--instruments must be symbols separated by commas';
  if (new Set(list).size !== list.length) return '--instruments lists a symbol twice';
  if (a.horizonDays !== undefined && !/^[1-9]\d?$/.test(a.horizonDays)) return '--horizon-days must be 1 to 99';
  if (a.runId !== undefined && !/^[A-Za-z0-9:._-]{1,150}$/.test(a.runId)) return '--run-id: letters, digits and : . _ -';
  if (a.maxLate !== undefined && !/^\d{1,4}$/.test(a.maxLate)) return '--max-late-minutes must be a whole number';
  return null;
}

export async function main(argv = process.argv.slice(2), { env = process.env, stdout = process.stdout, stderr = process.stderr, now = () => Date.now(), client: injectedClient, calendar: injectedCalendar, store: injectedStore } = {}) {
  const a = parseArgs(argv);
  const problem = usageProblem(a);
  if (problem) {
    stderr.write(`observe: ${problem}\nusage: observe.js --data-dir DIR --slot routine|reference [--git --branch B] [--at ISO] --instruments SYM,... [--horizon-days N] [--run-id ID] [--out FILE]\n`);
    return 2;
  }
  const instruments = a.instruments.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const { openStore } = await import('../../core/shared/index.js');
  const { createInspector } = await import('../../core/inspector/index.js');
  let store = injectedStore;
  try {
    if (!store) {
      store = a.git
        ? await openStore({ type: 'git', dir: resolve(a.dataDir), branch: a.branch || 'main', createBranch: (a.branch || 'main') !== 'main', author: { name: 'mingstreet-tools observer', email: 'observer@mingstreet-tools.invalid' } })
        : await openStore({ type: 'files', dir: resolve(a.dataDir) });
    }
    let client = injectedClient;
    if (!client) {
      const { createMcpClient } = await needModule('./mcp-client.js');
      client = createMcpClient({ ...(env.MINGSTREET_MCP_URL ? { url: env.MINGSTREET_MCP_URL } : {}), ownerKey: env.MCP_OWNER_KEY });
    }
    const inspector = createInspector({ store, liveTools: LIVE_TOOLS, describe: describeMingstreet });
    const deadline = now() + 15 * 60_000;
    let line;
    if (a.slot === 'routine') {
      const runId = a.runId || (env.GITHUB_RUN_ID ? `gh-${env.GITHUB_RUN_ID}` : `local-${new Date(now()).toISOString().slice(0, 16)}Z`);
      const r = await runRoutine({ inspector, client, instruments, runId, deadline });
      for (const o of r.observations) if (o.status !== 'ok') stderr.write(`observe: ${o.tool} ${o.subject ?? ''} ${o.status}${o.error ? `: ${o.error}` : ''}\n`);
      line = { run_id: r.run_id, observations: r.observations.length, ok: r.ok, partial: r.partial, failed: r.failed };
      if (r.observations.length && !r.ok && !r.partial) {
        // Every call failed: saved as failures, and the job shows red.
        stdout.write(`${JSON.stringify(line)}\n`);
        if (a.out) appendFileSync(resolve(a.out), `${JSON.stringify(line)}\n`);
        stderr.write('observe: every call failed\n');
        return 1;
      }
    } else {
      let calendar = injectedCalendar;
      if (!calendar) {
        const { createUsMarketCalendar } = await needModule('./calendar.js');
        calendar = createUsMarketCalendar();
      }
      const horizonDate = calendar.horizonEnd(a.at, Number(a.horizonDays || 1)).date;
      const r = await runReference({ inspector, client, instruments, referenceTime: a.at, horizonDate, runId: a.runId, deadline, now, ...(a.maxLate !== undefined ? { maxLateMinutes: Number(a.maxLate) } : {}) });
      for (const w of r.warnings) stderr.write(`observe: ${w}\n`);
      const rec = r.capture.record;
      line = { capture_id: rec.body.capture_id, seq: rec.seq, fingerprint: rec.fingerprint, created: r.capture.created };
      if (r.capture.foreign) stderr.write(`observe: capture ${rec.body.capture_id} was saved by another writer (${rec.writer?.kind}/${rec.writer?.id}), not this observer\n`);
    }
    const text = `${JSON.stringify(line)}\n`;
    stdout.write(text);
    if (a.out) appendFileSync(resolve(a.out), text);
    return 0;
  } catch (err) {
    stderr.write(`observe: ${err?.code ? `${err.code}: ` : ''}${err?.message || err}\n`);
    return 1;
  } finally {
    await store?.flush?.().catch(() => {});
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  process.exitCode = await main();
}
