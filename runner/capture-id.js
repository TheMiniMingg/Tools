#!/usr/bin/env node
// runner/capture-id.js: which capture record this job saved, for the arms.
//
// Before the capture step:
//   node runner/capture-id.js --data-dir data --count
//     writes inspector_len=<records in the inspector stream> to $GITHUB_OUTPUT
// After it:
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
import { appendFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../core/shared/index.js";
import { prepareCustodyDir } from "./lib/custody-branch.js";
import { addReceipt } from "./lib/receipts.js";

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
  console.error("usage: capture-id.js --data-dir DIR (--count | --at ISO-TIME --since N [--custody-dir DIR --branch B --date YYYY-MM-DD])");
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
const caps = (await inspectorRecords(Number(since))).filter((r) => r.format === "inspector.capture" && Date.parse(r.body?.reference_time ?? r.body?.referenceTime ?? "") === atMs);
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
const custodyDir = get("custody-dir");
if (custodyDir) {
  const branch = get("branch");
  const date = get("date");
  if (!branch || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) {
    console.error("capture-id: --custody-dir needs --branch and --date");
    process.exit(2);
  }
  const dir = await prepareCustodyDir({ repo: ROOT, dir: resolve(custodyDir) });
  const rc = await addReceipt({ dir, dataBranch: branch, date, receipt: { job: "capture", run_id: null, workflow_run: process.env.GITHUB_RUN_ID || null, records: [{ stream: "inspector", seq: cap.seq, fingerprint: cap.fingerprint, kind: "capture" }] } });
  if (!rc.ok) {
    console.error(`capture-id: ${rc.error}`);
    process.exit(1);
  }
}
out(`capture_id=${id}\ncapture_seq=${cap.seq}\ncapture_fp=${cap.fingerprint}\n`);
