// runner/lib/receipts.js: what each job wrote, kept on the custody branch.
//
// Records in the data repository say who wrote them, but anyone who can
// write there can say anything. The custody branch (this repository, which
// data-repository writers can't change) keeps a receipt for each job's own
// writes: the stream, seq and fingerprint of every record it created. The
// pilot and the weekly report count a forecast, a run or a settlement only
// if a receipt names it, and the arms use only the capture the capture
// job's receipt names.
//
// receipts/<data branch>/<YYYY-MM-DD>.json = { receipts: [{ job, arm,
// run_id, workflow_run, at, records: [{ stream, seq, fingerprint, kind }] }] }
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { CUSTODY_BRANCH, IDENTITY, git, isRace, syncCustodyDir } from "./custody-branch.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FP_RE = /^sha256:[0-9a-f]{64}$/;
const STREAM_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const receiptsPathFor = (dir, dataBranch, date) => join(dir, "receipts", dataBranch, `${date}.json`);

// One record a job created, as append returned it ({ record, created }), or
// null when it isn't one this job wrote. created false is someone else's,
// unless the caller knows it retried its own request (ownRetry).
export function receiptEntry(out, kind, { ownRetry = false } = {}) {
  const r = out?.record;
  if (!out || out.foreign === true || out.mismatch === true || !r) return null;
  if (out.created !== true && !(ownRetry && out.created === false)) return null;
  if (typeof r.stream !== "string" || !Number.isSafeInteger(r.seq) || typeof r.fingerprint !== "string" || !FP_RE.test(r.fingerprint)) return null;
  return { stream: r.stream, seq: r.seq, fingerprint: r.fingerprint, kind };
}

function valid(entry) {
  return entry && typeof entry.stream === "string" && STREAM_RE.test(entry.stream) && Number.isSafeInteger(entry.seq) && entry.seq >= 0 && FP_RE.test(entry.fingerprint ?? "");
}

// Adds a receipt and pushes it without force; a lost race starts again
// from the newer branch. Returns { ok, pushed, error }.
export async function addReceipt({ dir, dataBranch, date, receipt, remote = "origin", attempts = 10 }) {
  if (!DATE_RE.test(date)) throw new Error(`bad receipt date ${date}`);
  const records = (receipt.records || []).filter(valid);
  if (!records.length) return { ok: true, pushed: false };
  let last = null;
  let lastRace = true;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, Math.min(lastRace ? 4000 : 15_000, (lastRace ? 150 : 1000) * 2 ** (attempt - 2)) * (0.5 + Math.random())));
    try {
      await syncCustodyDir(dir, remote);
    } catch (err) {
      // A network failure: try again (a lost receipt loses the records).
      last = err?.message || String(err);
      lastRace = false;
      continue;
    }
    const file = receiptsPathFor(dir, dataBranch, date);
    let cur = { receipts: [] };
    try {
      cur = JSON.parse(await readFile(file, "utf8"));
      if (!Array.isArray(cur.receipts)) throw new Error("not a receipts file");
    } catch (err) {
      if (err?.code !== "ENOENT") return { ok: false, pushed: false, error: `${relative(dir, file)} can't be read (${err?.message || err})` };
      cur = { receipts: [] };
    }
    cur.receipts.push({ job: String(receipt.job), arm: receipt.arm ?? null, run_id: receipt.run_id ?? null, workflow_run: receipt.workflow_run ?? null, at: new Date().toISOString(), ...(receipt.recovered_by ? { recovered_by: String(receipt.recovered_by) } : {}), records });
    await mkdir(join(dir, "receipts", dataBranch), { recursive: true });
    await writeFile(file, `${JSON.stringify(cur)}\n`);
    await git(dir, ["add", "--", relative(dir, file)]);
    await git(dir, [...IDENTITY, "commit", "--quiet", "-m", `Receipt for ${receipt.job} on ${dataBranch}, ${date}`]);
    try {
      await git(dir, ["push", "--quiet", remote, `HEAD:refs/heads/${CUSTODY_BRANCH}`]);
      return { ok: true, pushed: true };
    } catch (err) {
      const text = `${err?.stderr || ""}${err?.message || ""}`;
      last = text;
      // A lost race starts again at once; anything else (a network failure)
      // is retried more slowly, since a lost receipt loses the records.
      lastRace = isRace(text);
    }
  }
  await syncCustodyDir(dir, remote).catch(() => {});
  return { ok: false, pushed: false, error: `the receipt couldn't be pushed to the ${CUSTODY_BRANCH} branch (${String(last).trim().split("\n").pop()})` };
}

// Every receipted record of a data branch (optionally from..to dates), as a
// Map fingerprint -> { stream, seq, kind, job, arm, run_id, workflow_run, date }.
export async function readReceipts(dir, dataBranch, { from = null, to = null } = {}) {
  const out = new Map();
  let names = [];
  try {
    names = await readdir(join(dir, "receipts", dataBranch));
  } catch (err) {
    if (err?.code === "ENOENT") return out;
    throw err;
  }
  for (const name of names.sort()) {
    const date = name.replace(/\.json$/, "");
    if (!DATE_RE.test(date) || (from && date < from) || (to && date > to)) continue;
    const v = JSON.parse(await readFile(join(dir, "receipts", dataBranch, name), "utf8"));
    for (const rc of v.receipts || []) {
      for (const e of rc.records || []) if (valid(e)) out.set(e.fingerprint, { stream: e.stream, seq: e.seq, kind: e.kind ?? null, job: rc.job, arm: rc.arm ?? null, run_id: rc.run_id ?? null, workflow_run: rc.workflow_run ?? null, date });
    }
  }
  return out;
}

// Records a person has looked at and accepted as lost (removed from the data
// repository after a job receipted them): receipts/<data branch>/lost.json
// = { lost: [{ stream, seq, fingerprint, reason, at }] }.
export const lostPathFor = (dir, dataBranch) => join(dir, "receipts", dataBranch, "lost.json");

async function readLost(dir, dataBranch) {
  try {
    const v = JSON.parse(await readFile(lostPathFor(dir, dataBranch), "utf8"));
    if (!Array.isArray(v.lost)) throw new Error("not a lost-records file");
    return v.lost;
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw new Error(`${relative(dir, lostPathFor(dir, dataBranch))} can't be read (${err?.message || err})`);
  }
}

// Every receipted record (from `from` on) that is missing from the data
// repository or is a different record now, less those a person accepted as
// lost. A job's receipt names only records it published, so one of these
// means the data repository lost or rewrote records after they were written,
// even before any check anchored them.
export async function receiptProblems(store, dir, dataBranch, { from = null } = {}) {
  const lost = new Set((await readLost(dir, dataBranch)).map((x) => `${x.stream}#${x.seq}#${x.fingerprint}`));
  const out = [];
  for (const [fp, e] of await readReceipts(dir, dataBranch, { from })) {
    if (lost.has(`${e.stream}#${e.seq}#${fp}`)) continue;
    const rec = await store.get(e.stream, e.seq).catch(() => null);
    if (!rec || rec.fingerprint !== fp) out.push({ kind: "receipted_record_lost", stream: e.stream, seq: e.seq, fingerprint: fp, detail: `${e.stream}#${e.seq} (${e.kind || "record"}, receipted by ${e.job}${e.run_id ? ` run ${e.run_id}` : ""} on ${e.date}) is ${rec ? "a different record now" : "missing"}` });
  }
  return out;
}

// A person accepting receipted records as lost, with a reason. Only records
// that are in fact missing or different can be accepted. Returns the file
// changed, or throws.
export async function acceptLost(store, dir, dataBranch, entries, reason) {
  const problems = await receiptProblems(store, dir, dataBranch);
  const cur = await readLost(dir, dataBranch);
  const at = new Date().toISOString();
  for (const want of entries) {
    // Already accepted (a re-run with the same inputs): nothing to add.
    if (cur.some((x) => x.stream === want.stream && x.seq === want.seq)) continue;
    const p = problems.find((x) => x.stream === want.stream && x.seq === want.seq);
    if (!p) throw new Error(`${want.stream}#${want.seq} is not a receipted record that is missing or different; nothing to accept`);
    cur.push({ stream: p.stream, seq: p.seq, fingerprint: p.fingerprint, reason, at });
  }
  await mkdir(join(dir, "receipts", dataBranch), { recursive: true });
  await writeFile(lostPathFor(dir, dataBranch), `${JSON.stringify({ lost: cur })}\n`);
  return lostPathFor(dir, dataBranch);
}

// A receipt that couldn't be pushed is kept as a pending receipt: a file in
// PENDING_RECEIPTS_DIR (the workflow uploads it as a run artifact, which
// data-repository writers can't make), so a later step (the forecast
// workflow's settle check, or "Restart tamper-check custody" with "receipts
// from run") can push it. Records in it count only once they are read back
// from the data repository with the same fingerprint (recoverReceipts).
export async function saveReceipt(opts, { pendingDir = process.env.PENDING_RECEIPTS_DIR || null } = {}) {
  let rc;
  try {
    rc = await addReceipt(opts);
  } catch (err) {
    rc = { ok: false, pushed: false, error: err?.message || String(err) };
  }
  if (rc.ok) return rc;
  const pending = await savePending(opts, pendingDir);
  return { ...rc, pending };
}

export async function savePending({ dataBranch, date, receipt }, pendingDir = process.env.PENDING_RECEIPTS_DIR || null) {
  if (!pendingDir) return null;
  const records = (receipt.records || []).filter(valid);
  if (!records.length) return null;
  await mkdir(pendingDir, { recursive: true });
  const name = `${String(receipt.job).replace(/[^a-z0-9-]/gi, "_")}-${process.env.GITHUB_RUN_ATTEMPT || "1"}-${Date.now()}.json`;
  const file = join(pendingDir, name);
  await writeFile(file, `${JSON.stringify({ pending_receipt: 1, data_branch: dataBranch, date, receipt: { job: String(receipt.job), arm: receipt.arm ?? null, run_id: receipt.run_id ?? null, workflow_run: receipt.workflow_run ?? null, records } })}\n`);
  return file;
}

// Pushes pending receipts found under `fromDir` (any depth) for `dataBranch`:
// only records the data repository holds with the same fingerprint and that
// no receipt names yet. Returns { recovered, skipped, errors }.
export async function recoverReceipts({ store, dir, dataBranch, fromDir, workflowRun = null, remote = "origin" }) {
  const files = [];
  const walk = async (d) => {
    let names = [];
    try {
      names = await readdir(d, { withFileTypes: true });
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    for (const e of names) {
      if (e.isDirectory()) await walk(join(d, e.name));
      else if (e.isFile() && e.name.endsWith(".json")) files.push(join(d, e.name));
    }
  };
  await walk(fromDir);
  const out = { recovered: 0, skipped: 0, errors: [] };
  const have = await readReceipts(dir, dataBranch);
  for (const f of files.sort()) {
    let p;
    try {
      p = JSON.parse(await readFile(f, "utf8"));
    } catch (err) {
      out.errors.push(`${f}: ${err?.message || err}`);
      continue;
    }
    if (p?.pending_receipt !== 1 || p.data_branch !== dataBranch || !DATE_RE.test(p.date ?? "") || !p.receipt || !/^(capture|arm-a|arm-b|settle)$/.test(p.receipt.job ?? "")) {
      out.skipped++;
      continue;
    }
    const keep = [];
    for (const e of (p.receipt.records || []).filter(valid)) {
      if (have.has(e.fingerprint)) continue;
      const rec = await store.get(e.stream, e.seq).catch(() => null);
      if (rec && rec.fingerprint === e.fingerprint) keep.push(e);
      else out.skipped++;
    }
    if (!keep.length) continue;
    const rc = await addReceipt({ dir, dataBranch, date: p.date, remote, receipt: { ...p.receipt, records: keep, recovered_by: workflowRun } });
    if (!rc.ok) out.errors.push(rc.error);
    else {
      out.recovered += keep.length;
      for (const e of keep) have.set(e.fingerprint, e);
    }
  }
  return out;
}
