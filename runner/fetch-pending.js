#!/usr/bin/env node
// runner/fetch-pending.js: downloads the pending receipts (artifacts named
// pending-receipts-*) that this repository's forecast or settle workflow
// runs kept when a receipt couldn't be pushed to the custody branch
// (runner/lib/receipts.js). Only runs of those two workflows in this
// repository count: an artifact can be made only by this repository's own
// jobs, never by a data-repository writer.
//
//   node runner/fetch-pending.js --out DIR --run RUN_ID
//   node runner/fetch-pending.js --out DIR --workflow settle.yml --since ISO
//
// Env: GITHUB_TOKEN (actions: read), GITHUB_REPOSITORY, GITHUB_API_URL.
// Then pass DIR to runner/custody.js or runner/settle.js as
// --recover-receipts, which pushes only records the data repository holds
// with the same fingerprint.
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const get = (k) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
};
const WORKFLOWS = [".github/workflows/forecast.yml", ".github/workflows/settle.yml"];
const repo = process.env.GITHUB_REPOSITORY;
const api = process.env.GITHUB_API_URL || "https://api.github.com";
const token = process.env.GITHUB_TOKEN;
const outDir = get("out");
const runArg = get("run");
const workflow = get("workflow");
const since = get("since");
if (!outDir || !repo || !token || (!runArg && !(workflow && since))) {
  console.error("usage: fetch-pending.js --out DIR (--run RUN_ID | --workflow forecast.yml|settle.yml --since ISO); needs GITHUB_TOKEN and GITHUB_REPOSITORY");
  process.exit(2);
}
if (runArg && !/^\d{1,20}$/.test(runArg)) {
  console.error(`fetch-pending: --run takes a workflow run id (digits), not ${JSON.stringify(runArg)}`);
  process.exit(2);
}
if (workflow && !WORKFLOWS.includes(`.github/workflows/${workflow}`)) {
  console.error(`fetch-pending: --workflow is forecast.yml or settle.yml`);
  process.exit(2);
}
const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
async function json(path) {
  const r = await fetch(`${api}${path}`, { headers });
  if (!r.ok) throw new Error(`GET ${path}: ${r.status}`);
  return r.json();
}

let runs;
if (runArg) runs = [await json(`/repos/${repo}/actions/runs/${runArg}`)];
else {
  const v = await json(`/repos/${repo}/actions/workflows/${workflow}/runs?created=${encodeURIComponent(`>=${since}`)}&per_page=50`);
  runs = v.workflow_runs || [];
}
let n = 0;
for (const run of runs) {
  if (run.repository?.full_name !== repo || !WORKFLOWS.includes(run.path?.replace(/@.*$/, ""))) {
    console.error(`fetch-pending: run ${run.id} is not one of this repository's forecast or settle runs; skipped`);
    if (runArg) process.exit(1);
    continue;
  }
  const arts = await json(`/repos/${repo}/actions/runs/${run.id}/artifacts?per_page=100`);
  for (const a of arts.artifacts || []) {
    if (!/^pending-receipts-[A-Za-z0-9_-]{1,80}$/.test(a.name) || a.expired) continue;
    const r = await fetch(`${api}/repos/${repo}/actions/artifacts/${a.id}/zip`, { headers });
    if (!r.ok) throw new Error(`artifact ${a.name} of run ${run.id}: ${r.status}`);
    const dir = resolve(outDir, `${run.id}`, a.name);
    await mkdir(dir, { recursive: true });
    const zip = join(dir, "a.zip");
    await writeFile(zip, Buffer.from(await r.arrayBuffer()));
    execFileSync("unzip", ["-q", "-o", zip, "-d", dir], { stdio: "inherit" });
    n++;
  }
}
console.log(`fetch-pending: ${n} pending-receipt artifact(s) from ${runs.length} run(s)`);
