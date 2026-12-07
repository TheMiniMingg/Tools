// runner/lib/custody-branch.js: where the tamper-check anchors live
// (docs/INTERFACES.md, checkAndAdvanceAnchors): one file per data branch,
// anchors/<branch>.json, committed to the `custody` branch of this tools
// repository. That branch is protected against force pushes and deletion and
// written only by the anchoring steps, so it has one current value that
// doesn't expire and that writers of the data repository can't change.
//
// Every check works on a fresh copy of the branch: fetch, check (which moves
// the anchors forward), commit, push without force. A rejected push means
// another check wrote first: fetch again and run the check again (git's own
// compare-and-swap; never resolved by overwriting).
//
// test-ledger starts as a copy of main, so while it has no file of its own
// it starts from main's current file (never an older copy), with
// `fallback` set: a stream main's anchors don't name then fails the check.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, copyFile, mkdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const run = promisify(execFile);
export const CUSTODY_BRANCH = "custody";
const IDENTITY = ["-c", "user.name=mingstreet-tools runner", "-c", "user.email=runner@mingstreet-tools.invalid"];

export function anchorsPathFor(dir, dataBranch) {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(String(dataBranch)) || String(dataBranch).startsWith(".")) throw new Error(`not a data branch name: ${JSON.stringify(dataBranch)}`);
  return join(dir, "anchors", `${dataBranch}.json`);
}

async function git(dir, args, opts = {}) {
  return run("git", ["-C", dir, ...args], { maxBuffer: 16 * 1024 * 1024, ...opts });
}

const exists = (p) => access(p).then(() => true, () => false);

// Does the remote have the custody branch? 0 = yes, 2 = no; anything else
// (network, auth) is an error, never "missing".
async function remoteHasBranch(dir, remote) {
  try {
    await git(dir, ["ls-remote", "--exit-code", "--heads", remote, CUSTODY_BRANCH]);
    return true;
  } catch (err) {
    if (err?.code === 2) return false;
    throw new Error(`could not reach this repository to read the ${CUSTODY_BRANCH} branch (git ls-remote exit ${err?.code ?? "?"})`);
  }
}

// A separate working tree of the tools checkout at `dir`, holding the
// newest custody branch (or nothing, before the branch exists).
export async function prepareCustodyDir({ repo, dir, remote = "origin" }) {
  const abs = resolve(dir);
  if (!(await exists(join(abs, ".git")))) {
    await git(repo, ["worktree", "add", "--detach", "--force", abs, "HEAD"]);
  }
  await syncCustodyDir(abs, remote);
  return abs;
}

// Bring `dir` to the remote's current custody branch, dropping any local
// change (an unpushed anchors file from a lost race).
export async function syncCustodyDir(dir, remote = "origin") {
  if (await remoteHasBranch(dir, remote)) {
    await git(dir, ["fetch", "--quiet", remote, `+refs/heads/${CUSTODY_BRANCH}:refs/remotes/${remote}/${CUSTODY_BRANCH}`]);
    await git(dir, ["checkout", "--quiet", "--force", "--detach", `refs/remotes/${remote}/${CUSTODY_BRANCH}`]);
    await git(dir, ["clean", "-fdxq"]);
    return { existed: true };
  }
  // No custody branch yet (the very first check): an empty tree.
  await git(dir, ["checkout", "--quiet", "--force", "--orphan", `${CUSTODY_BRANCH}-new-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`]);
  await git(dir, ["rm", "-rfq", "--ignore-unmatch", "."]);
  await git(dir, ["clean", "-fdxq"]);
  return { existed: false };
}

// Run `check(file, { fallback })` against the current custody branch and
// publish the moved anchors. `check` returns checkAndAdvanceAnchors' result
// (it writes the file). Returns that result plus { pushed, attempts,
// fallback }. A failed check publishes nothing.
export async function checkOnCustodyBranch({ dir, dataBranch, check, remote = "origin", attempts = 6, message, extraFiles = () => [] }) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await syncCustodyDir(dir, remote);
    const file = anchorsPathFor(dir, dataBranch);
    const mainFile = anchorsPathFor(dir, "main");
    let fallback = false;
    if (dataBranch !== "main" && !(await exists(file)) && (await exists(mainFile))) {
      await mkdir(join(dir, "anchors"), { recursive: true });
      await copyFile(mainFile, file);
      fallback = true;
    }
    const r = await check(file, { fallback });
    if (!r?.ok) {
      // Nothing is published, and nothing is left behind (a copy of main's
      // file must never be read later as this branch's own).
      await syncCustodyDir(dir, remote);
      return { ...r, pushed: false, attempts: attempt, fallback, file };
    }
    const rel = `anchors/${dataBranch}.json`;
    // A file moved aside by a restart is committed too, as evidence.
    const extra = extraFiles().map((f) => relative(dir, f));
    await git(dir, ["add", "-A", "--", rel, ...extra]);
    const changed = await git(dir, ["diff", "--cached", "--quiet"]).then(() => false, (err) => {
      if (err?.code === 1) return true;
      throw err;
    });
    if (!changed) return { ...r, pushed: false, attempts: attempt, fallback, file };
    await git(dir, [...IDENTITY, "commit", "--quiet", "-m", message || `Anchors for ${dataBranch}: generation ${r.generation ?? "?"}`]);
    try {
      await git(dir, ["push", "--quiet", remote, `HEAD:refs/heads/${CUSTODY_BRANCH}`]);
      return { ...r, pushed: true, attempts: attempt, fallback, file };
    } catch (err) {
      const text = `${err?.stderr || ""}${err?.message || ""}`;
      // Another check pushed first: start again from its file.
      if (/rejected|non-fast-forward|fetch first|stale info|cannot lock ref/i.test(text)) {
        last = text;
        continue;
      }
      throw new Error(`could not publish the anchors to the ${CUSTODY_BRANCH} branch: ${text.trim().split("\n").slice(-3).join(" ")}`);
    }
  }
  throw new Error(`could not publish the anchors to the ${CUSTODY_BRANCH} branch after ${attempts} attempts (other checks kept writing first)${last ? `: ${last.trim().split("\n").pop()}` : ""}`);
}

// Read-only: the current file for `dataBranch` (or main's, for a branch
// that has none yet), for a job that only verifies (the weekly report).
export async function currentAnchorsFile({ dir, dataBranch }) {
  const file = anchorsPathFor(dir, dataBranch);
  if (await exists(file)) return { file, fallback: false };
  const mainFile = anchorsPathFor(dir, "main");
  if (dataBranch !== "main" && (await exists(mainFile))) return { file: mainFile, fallback: true };
  return { file: null, fallback: false };
}

// The newest custody period (started_at) this data branch's run records
// name, and the highest generation recorded in it (details_start /
// details_end: custody_started_at, custody_generation). The next check
// passes that generation as minGeneration, so an older copy of the anchors
// file is refused (CUSTODY_ROLLED_BACK); a file from an older period is
// refused too. A restart starts a new period, so its generations count anew.
export async function recordedCustody(ledger, { to, days = 45 } = {}) {
  const none = { startedAt: null, generation: 0 };
  if (typeof ledger?.runs !== "function" || !/^\d{4}-\d{2}-\d{2}$/.test(String(to))) return none;
  const end = new Date(`${to}T00:00:00Z`);
  const from = new Date(end.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  let startedAt = null;
  let generation = 0;
  for (const r of await ledger.runs({ from, to })) {
    for (const d of [r?.details_start, r?.details_end]) {
      const s = d?.custody_started_at;
      const g = d?.custody_generation;
      if (typeof s !== "string" || !Number.isSafeInteger(g)) continue;
      if (!startedAt || s > startedAt) {
        startedAt = s;
        generation = g;
      } else if (s === startedAt && g > generation) generation = g;
    }
  }
  return { startedAt, generation };
}
