#!/usr/bin/env node
// runner/capture-id.js: which capture record this job saved, for the arms.
//
// Before the capture step:
//   node runner/capture-id.js --data-dir data --count
//     writes inspector_len=<records in the inspector stream> to $GITHUB_OUTPUT
// After it:
//   node runner/capture-id.js --data-dir data --at ISO --since N --line FILE
//     FILE holds the line the observer (or the dry capture) printed,
//     { capture_id, seq, fingerprint, created } (docs/INTERFACES.md, 3: read
//     seq and fingerprint from it, not from a fresh lookup). The record at
//     that seq in this checkout must be that capture, for that reference
//     time. A new capture (created: true) must have been added since the
//     count; a capture that was already there (created: false, a rerun of
//     this job) counts only if this workflow run's capture job already
//     receipted it on the custody branch.
//   Without --line (older releases):
//   node runner/capture-id.js --data-dir data --at ISO --since N
//     [--custody-dir DIR --branch B --date YYYY-MM-DD]
//     writes capture_id, capture_seq and capture_fp: the one capture record
//     for that reference time added since the count. Read from this job's
//     own checkout, without fetching. None, or more than one (someone else's
//     arrived with the job's own, and records are dated by their writers),
//     exits 1, and the arms then use no capture. The arms read exactly that
//     record (seq and fingerprint), so another record with the same capture
//     ID or time is never used. With --custody-dir the record also gets a
//     receipt on the custody branch (runner/lib/receipts.js).
import { appendFileSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../core/shared/index.js";
import { prepareCustodyDir } from "./lib/custody-branch.js";
import { saveReceipt, readReceipts } from "./lib/receipts.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const get = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
};
const out = (text) => {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
  else process.stdout.write(text);
};
const dataDir = get("data-dir");
const counting = argv.includes("--count");
const at = get("at");
const since = get("since");
if (!dataDir || (!counting && (!at || !/T.*Z$/.test(at) || !Number.isFinite(Date.parse(at)) || !/^\d{1,9}$/.test(since ?? "")))) {
  console.error("usage: capture-id.js --data-dir DIR (--count | --at ISO-TIME --since N [--line FILE] [--custody-dir DIR --branch B --date YYYY-MM-DD])");
  process.exit(2);
}
const store = await openStore({ type: "git", dir: resolve(dataDir), push: false, offline: true });

async function inspectorRecords(from = 0) {
  const recs = [];
  for (let q = from; ; q++) {
    const rec = await store.get("inspector", q).catch(() => null);
    if (!rec) break;
    recs.push(rec);
  }
  return recs;
}

if (counting) {
  out(`inspector_len=${(await inspectorRecords()).length}\n`);
  process.exit(0);
}
const atMs = Date.parse(at);
const isCapAt = (r) => r?.format === "inspector.capture" && Date.parse(r.body?.reference_time ?? r.body?.referenceTime ?? "") === atMs;
let caps;
let alreadyReceipted = false;
const lineFile = get("line");
if (lineFile) {
  // The last JSON line in the file is the capture this job's step saved.
  let line = null;
  try {
    const lines = readFileSync(resolve(lineFile), "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
    line = JSON.parse(lines[lines.length - 1]);
  } catch (err) {
    console.error(`capture-id: the capture step printed no capture line to ${lineFile} (${err?.message || err}); the arms get no capture`);
    process.exit(1);
  }
  const seq = line?.seq;
  if (!Number.isSafeInteger(seq) || seq < 0 || !/^sha256:[0-9a-f]{64}$/.test(line?.fingerprint ?? "") || typeof line?.created !== "boolean") {
    console.error("capture-id: the capture line has no usable seq, fingerprint or created flag");
    process.exit(1);
  }
  const rec = await store.get("inspector", seq).catch(() => null);
  if (!isCapAt(rec) || rec.fingerprint !== line.fingerprint || String(rec.body?.capture_id ?? "") !== String(line.capture_id ?? "")) {
    console.error(`capture-id: inspector#${seq} in this checkout is not the capture the step printed (${String(line.capture_id).slice(0, 80)} for ${at}); the arms get no capture`);
    process.exit(1);
  }
  if (line.created && seq < Number(since)) {
    console.error(`capture-id: the step says it created inspector#${seq}, but that record was there before the capture step; the arms get no capture`);
    process.exit(1);
  }
  if (!line.created) {
    // Saved before this step ran: this workflow run's own capture only if
    // its capture job receipted it (a rerun after the receipt).
    const custodyDir = get("custody-dir");
    const branch = get("branch");
    if (custodyDir && branch) {
      const dir = await prepareCustodyDir({ repo: ROOT, dir: resolve(custodyDir) });
      const have = await readReceipts(dir, branch).catch(() => new Map());
      const r = have.get(rec.fingerprint);
      alreadyReceipted = Boolean(r && r.job === "capture" && r.seq === seq && process.env.GITHUB_RUN_ID && String(r.workflow_run) === String(process.env.GITHUB_RUN_ID));
    }
    if (!alreadyReceipted) {
      console.error(`capture-id: the capture for ${at} (inspector#${seq}) was already there before this step, and no receipt shows this workflow run's capture job saved it; the arms get no capture. A rerun of the capture job can only reuse a capture its own run receipted`);
      process.exit(1);
    }
  }
  caps = [rec];
} else {
  caps = (await inspectorRecords(Number(since))).filter(isCapAt);
}
if (caps.length !== 1) {
  console.error(
    caps.length
      ? `capture-id: this checkout holds ${caps.length} captures for ${at} added since the count (${caps.map((r) => `inspector#${r.seq}`).join(", ")}); only one can be the capture job's, so none is used. Look at the data repository's recent commits`
      : `capture-id: this checkout has no capture for ${at} added since the count`,
  );
  process.exit(1);
}
const cap = caps[0];
const id = String(cap.body?.capture_id ?? cap.body?.captureId ?? "");
if (!/^[A-Za-z0-9:._-]{1,128}$/.test(id) || !/^sha256:[0-9a-f]{64}$/.test(cap.fingerprint ?? "")) {
  console.error(`capture-id: inspector#${cap.seq} has no usable capture ID or fingerprint`);
  process.exit(1);
}
// Another capture record anywhere in the stream with the same capture ID or
// reference time (one placed before the count, say): the ledger finds
// captures by ID, so the day can't use either.
const twins = (await inspectorRecords(0)).filter((r) => r.seq !== cap.seq && r.format === "inspector.capture" && (String(r.body?.capture_id ?? r.body?.captureId ?? "") === id || Date.parse(r.body?.reference_time ?? r.body?.referenceTime ?? "") === atMs));
if (twins.length) {
  console.error(`capture-id: ${twins.map((r) => `inspector#${r.seq}`).join(", ")} ${twins.length > 1 ? "have" : "has"} the same capture ID or reference time as this job's capture (inspector#${cap.seq}); the ledger couldn't tell them apart, so none is used. Look at the data repository's recent commits`);
  process.exit(1);
}
// The outputs first: a receipt that can't be pushed is kept as a pending
// receipt (the settle check pushes it), and doesn't cost the arms the day.
out(`capture_id=${id}\ncapture_seq=${cap.seq}\ncapture_fp=${cap.fingerprint}\n`);
const custodyDir = get("custody-dir");
if (custodyDir && !alreadyReceipted) {
  const branch = get("branch");
  const date = get("date");
  if (!branch || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) {
    console.error("capture-id: --custody-dir needs --branch and --date");
    process.exit(2);
  }
  const dir = await prepareCustodyDir({ repo: ROOT, dir: resolve(custodyDir) });
  const rc = await saveReceipt({ dir, dataBranch: branch, date, receipt: { job: "capture", run_id: null, workflow_run: process.env.GITHUB_RUN_ID || null, records: [{ stream: "inspector", seq: cap.seq, fingerprint: cap.fingerprint, kind: "capture" }] } });
  if (!rc.ok) {
    console.error(`capture-id: ${rc.error}${rc.pending ? " (kept as a pending receipt; the settle check pushes it)" : ""}`);
    process.exit(1);
  }
}
