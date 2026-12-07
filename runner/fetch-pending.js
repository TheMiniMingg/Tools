#!/usr/bin/env node
// runner/fetch-pending.js: downloads the pending receipts (artifacts named
// pending-receipts-*) that this repository's forecast or settle workflow
// runs kept when a receipt couldn't be pushed to the custody branch
// (runner/lib/receipts.js). Only scheduled or by-hand runs of those two
// workflows, from this repository's default branch, count: a pull-request
// run (a fork's, say) runs the pull request's own workflow file and could
// upload anything, so its artifacts are never read.
//
// Writes DIR/sources.json ({ runs: { "<run id>": { workflow, date_from,
// date_to } } }) and each run's artifacts under DIR/<run id>/; the
// recovery trusts a pending file only for the run, jobs and dates its
// directory's source allows.
//
//   node runner/fetch-pending.js --out DIR --run RUN_ID
//   node runner/fetch-pending.js --out DIR --workflow settle.yml --since ISO
//
// Env: GITHUB_TOKEN (actions: read), GITHUB_REPOSITORY, GITHUB_API_URL.
// Then pass DIR to runner/custody.js or runner/settle.js as
// --recover-receipts, which pushes only records the data repository holds
// with the same fingerprint.
import { mkdir, writeFile } from "node:fs/promises";
import { trustedRun, runDates } from "./lib/pending-source.js";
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

const repoInfo = await json(`/repos/${repo}`);
const defaultBranch = repoInfo.default_branch;
if (!defaultBranch) throw new Error("fetch-pending: couldn't read the repository's default branch");
let runs;
if (runArg) runs = [await json(`/repos/${repo}/actions/runs/${runArg}`)];
else {
  runs = [];
  for (let page = 1; page <= 5; page++) {
    const v = await json(`/repos/${repo}/actions/workflows/${workflow}/runs?created=${encodeURIComponent(`>=${since}`)}&per_page=100&page=${page}`);
    runs.push(...(v.workflow_runs || []));
    if ((v.workflow_runs || []).length < 100) break;
  }
}
let n = 0;
const sources = {};
await mkdir(resolve(outDir), { recursive: true });
for (const run of runs) {
  const why = trustedRun(run, { repo, defaultBranch, workflows: WORKFLOWS });
  if (why) {
    console.error(`fetch-pending: run ${run.id} skipped: ${why}`);
    if (runArg) process.exit(1);
    continue;
  }
  sources[String(run.id)] = { workflow: run.path.replace(/@.*$/, "").endsWith("/settle.yml") ? "settle" : "forecast", ...runDates(run) };
  const arts = await json(`/repos/${repo}/actions/runs/${run.id}/artifacts?per_page=100`);
  for (const a of arts.artifacts || []) {
    if (!/^pending-receipts-[A-Za-z0-9_-]{1,80}$/.test(a.name) || a.expired) continue;
    const r = await fetch(`${api}/repos/${repo}/actions/artifacts/${a.id}/zip`, { headers });
    if (!r.ok) throw new Error(`artifact ${a.name} of run ${run.id}: ${r.status}`);
    const dir = resolve(outDir, `${run.id}`, a.name);
    if (!dir.startsWith(resolve(outDir, `${run.id}`) + "/")) continue;
    await mkdir(dir, { recursive: true });
    const zip = join(dir, "a.zip");
    await writeFile(zip, Buffer.from(await r.arrayBuffer()));
    execFileSync("unzip", ["-q", "-o", zip, "-d", dir], { stdio: "inherit" });
    n++;
  }
}
// Written last, outside every run's directory, so no artifact can supply it.
await writeFile(resolve(outDir, "sources.json"), `${JSON.stringify({ runs: sources })}\n`);
console.log(`fetch-pending: ${n} pending-receipt artifact(s) from ${Object.keys(sources).length} trusted run(s) of ${runs.length}`);
