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
import { appendFile, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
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
    // A seq reused after a restart can be lost a second time with another
    // fingerprint, so match all three.
    const p = problems.find((x) => x.stream === want.stream && x.seq === want.seq && (!want.fingerprint || x.fingerprint === want.fingerprint));
    if (!p && cur.some((x) => x.stream === want.stream && x.seq === want.seq && (!want.fingerprint || x.fingerprint === want.fingerprint))) continue;
    if (!p) throw new Error(`${want.stream}#${want.seq}${want.fingerprint ? ` (${want.fingerprint.slice(0, 19)}…)` : ""} is not a receipted record that is missing or different; nothing to accept`);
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
  // The job says so in its outputs, so the settle check knows to expect a
  // pending receipt (and fails if it can't read one).
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, "receipt_pending=true\n").catch(() => {});
  await writeFile(file, `${JSON.stringify({ pending_receipt: 1, data_branch: dataBranch, date, receipt: { job: String(receipt.job), arm: receipt.arm ?? null, run_id: receipt.run_id ?? null, workflow_run: receipt.workflow_run ?? null, records } })}\n`);
  return file;
}

// Which jobs each source workflow runs: a pending receipt may only claim a
// job its own workflow has.
export const JOBS_BY_WORKFLOW = { forecast: ["capture", "arm-a", "arm-b"], settle: ["settle"] };
export const SOURCES_FILE = "sources.json";
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

// Pushes pending receipts found under `fromDir` for `dataBranch`: only
// records the data repository holds with the same fingerprint and that no
// receipt names yet.
//
// Each file must come from a run of this repository's own forecast or
// settle workflow, and may only claim that run (receipt.workflow_run), a
// job that workflow has, and a date in the run's window. The source is
// either `run` ({ workflow, run_id, date_from, date_to }: every file under
// fromDir is that run's, as in the forecast workflow's settle check), or
// fromDir/sources.json written by runner/fetch-pending.js ({ runs: { "<run
// id>": { workflow, date_from, date_to } } }, the files of run N under
// fromDir/N/). A file's own contents never say where it came from.
//
// Returns { files, recovered, skipped, skips: [{ file, reason, detail }],
// errors, problems }. problems are skips a person must look at (a record
// that is a different record now, a file from an unknown or wrong source,
// or no file at all for this branch); callers fail on them.
export async function recoverReceipts({ store, dir, dataBranch, fromDir, run = null, workflowRun = null, remote = "origin" }) {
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
      else if (e.isFile() && e.name.endsWith(".json") && !(d === fromDir && e.name === SOURCES_FILE)) files.push(join(d, e.name));
    }
  };
  await walk(fromDir);
  const out = { files: files.length, recovered: 0, skipped: 0, skips: [], errors: [], problems: [] };
  const skip = (f, reason, detail, problem = false) => {
    out.skipped++;
    const s = { file: relative(fromDir, f), reason, detail };
    out.skips.push(s);
    if (problem) out.problems.push(s);
  };
  let sources = null;
  if (!run) {
    try {
      sources = JSON.parse(await readFile(join(fromDir, SOURCES_FILE), "utf8")).runs;
      if (!sources || typeof sources !== "object") throw new Error("no runs");
    } catch (err) {
      if (files.length) out.problems.push({ file: SOURCES_FILE, reason: "no_source", detail: `the pending receipts have no ${SOURCES_FILE} (runner/fetch-pending.js writes it) and no run was named, so none can be trusted (${err?.message || err})` });
      return out;
    }
  }
  const sourceOf = (f) => {
    if (run) return run;
    const first = relative(fromDir, f).split(/[\\/]/)[0];
    const s = /^\d{1,20}$/.test(first) ? sources[first] : null;
    return s ? { ...s, run_id: first } : null;
  };
  const have = await readReceipts(dir, dataBranch);
  let forBranch = 0;
  for (const f of files.sort()) {
    let p;
    try {
      p = JSON.parse(await readFile(f, "utf8"));
    } catch (err) {
      out.errors.push(`${relative(fromDir, f)}: ${err?.message || err}`);
      continue;
    }
    if (p?.pending_receipt !== 1 || !p.receipt || !DATE_RE.test(p.date ?? "")) {
      skip(f, "not_pending", "not a pending-receipt file", true);
      continue;
    }
    if (p.data_branch !== dataBranch) {
      skip(f, "other_branch", `for branch ${String(p.data_branch).slice(0, 40)}, not ${dataBranch}`);
      continue;
    }
    forBranch++;
    const src = sourceOf(f);
    const jobs = src ? JOBS_BY_WORKFLOW[src.workflow] : null;
    if (!src || !jobs) {
      skip(f, "no_source", "not from a known run of this repository's forecast or settle workflow", true);
      continue;
    }
    if (!jobs.includes(p.receipt.job)) {
      skip(f, "wrong_job", `claims job ${String(p.receipt.job).slice(0, 20)}, which the ${src.workflow} workflow doesn't run`, true);
      continue;
    }
    if (String(p.receipt.workflow_run ?? "") !== String(src.run_id)) {
      skip(f, "wrong_run", `claims run ${String(p.receipt.workflow_run).slice(0, 24)} but came from run ${src.run_id}`, true);
      continue;
    }
    if ((src.date_from && p.date < src.date_from) || (src.date_to && p.date > src.date_to)) {
      skip(f, "wrong_date", `dated ${p.date}, outside run ${src.run_id}'s dates ${src.date_from || "…"} to ${src.date_to || "…"}`, true);
      continue;
    }
    const keep = [];
    for (const e of (p.receipt.records || []).filter(valid)) {
      if (have.has(e.fingerprint)) continue;
      const rec = await store.get(e.stream, e.seq).catch(() => null);
      if (rec && rec.fingerprint === e.fingerprint) keep.push(e);
      // Never reached the data repository (the push failed): nothing to
      // receipt, and nothing counts.
      else if (!rec) skip(f, "missing", `${e.stream}#${e.seq} (${e.kind || "record"}) is not in the data repository; it never landed or was removed`);
      else skip(f, "different", `${e.stream}#${e.seq} (${e.kind || "record"}) is a different record in the data repository now`, true);
    }
    if (!keep.length) continue;
    const rc = await addReceipt({ dir, dataBranch, date: p.date, remote, receipt: { ...p.receipt, records: keep, recovered_by: workflowRun ?? "by hand" } });
    if (!rc.ok) out.errors.push(rc.error);
    else {
      out.recovered += keep.length;
      for (const e of keep) have.set(e.fingerprint, e);
    }
  }
  if (files.length && !forBranch) out.problems.push({ file: "", reason: "no_file_for_branch", detail: `none of the ${files.length} pending-receipt file(s) is for branch ${dataBranch}; pick the branch the run wrote to` });
  return out;
}

// One line per skip, for a run page.
export function describeRecovery(rr, limit = 12) {
  const lines = [];
  if (rr.recovered) lines.push(`Pending receipts pushed for ${rr.recovered} record(s) that reached the data repository.`);
  const shown = [...rr.problems.filter((p) => !rr.skips.includes(p)), ...rr.skips].slice(0, limit);
  for (const s of shown) lines.push(`- ${rr.problems.includes(s) ? "**Needs a look:** " : "Skipped: "}${s.file ? `${s.file}: ` : ""}${s.detail}`);
  const more = rr.skips.length + rr.problems.filter((p) => !rr.skips.includes(p)).length - shown.length;
  if (more > 0) lines.push(`- …and ${more} more`);
  return lines;
}
