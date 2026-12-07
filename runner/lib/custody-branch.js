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
  // The full ref name, compared exactly: ls-remote's patterns match the end
  // of a ref, so a branch named feature/custody would also answer "custody".
  const ref = `refs/heads/${CUSTODY_BRANCH}`;
  try {
    const { stdout } = await git(dir, ["ls-remote", "--exit-code", "--heads", remote, ref]);
    return stdout.split("\n").some((line) => line.split("\t")[1] === ref);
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
    let r;
    try {
      r = await check(file, { fallback });
    } catch (err) {
      // Nothing is left behind (a copy of main's file must never be read
      // later as this branch's own).
      await syncCustodyDir(dir, remote).catch(() => {});
      throw err;
    }
    const rel = `anchors/${dataBranch}.json`;
    if (!r?.ok) {
      // A refused check may still record what it saw in the file (core:
      // `attempted`); that is published so the protection doesn't live on
      // one runner only. A copy of main's file (fallback) never is.
      let pushed = false;
      if (!fallback && (await exists(file))) {
        await git(dir, ["add", "--", rel]);
        const changed = await git(dir, ["diff", "--cached", "--quiet"]).then(() => false, (err) => (err?.code === 1 ? true : Promise.reject(err)));
        if (changed) {
          await git(dir, [...IDENTITY, "commit", "--quiet", "-m", `Refused check on ${dataBranch}: ${r.reason || "failed"}`]);
          pushed = await git(dir, ["push", "--quiet", remote, `HEAD:refs/heads/${CUSTODY_BRANCH}`]).then(() => true, () => false);
        }
      }
      await syncCustodyDir(dir, remote);
      return { ...r, pushed, attempts: attempt, fallback, file };
    }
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
      // Another check pushed first: start again from its file. Two pushes at
      // once can also end in "[remote rejected] ... (failed to update ref)" or
      // "cannot lock ref" on the server: that is a race too. A push the
      // server declined (a branch rule, a hook) is not; retrying is bounded
      // either way.
      if (isRace(text)) {
        last = text;
        continue;
      }
      const rule = isRefusal(text) ? ` The server refused the push: check the ${CUSTODY_BRANCH} branch's rules (they must allow the workflow's own pushes; see setup step 1c).` : "";
      throw new Error(`could not publish the anchors to the ${CUSTODY_BRANCH} branch: ${text.trim().split("\n").slice(-3).join(" ")}.${rule}`);
    }
  }
  throw new Error(`could not publish the anchors to the ${CUSTODY_BRANCH} branch after ${attempts} attempts (other checks kept writing first)${last ? `: ${last.trim().split("\n").pop()}` : ""}`);
}

const isRefusal = (text) => /declined|rule|hook|GH0\d\d|protected branch/i.test(text);
export const isRace = (text) => !isRefusal(text) && /non-fast-forward|fetch first|stale info|cannot lock ref|failed to update ref|incorrect old value|reference already exists/i.test(text);

// Read-only: the current file for `dataBranch` (or main's, for a branch
// that has none yet), for a job that only verifies (the weekly report).
export async function currentAnchorsFile({ dir, dataBranch }) {
  const file = anchorsPathFor(dir, dataBranch);
  if (await exists(file)) return { file, fallback: false };
  const mainFile = anchorsPathFor(dir, "main");
  if (dataBranch !== "main" && (await exists(mainFile))) return { file: mainFile, fallback: true };
  return { file: null, fallback: false };
}

// Every version of anchors/<dataBranch>.json in the custody branch's history
// (newest first), read from git: the branch is protected against force
// pushes, so its history only grows, and data-repository writers can't
// change it. Each entry: { commit, deleted, startedAt, generation }.
export async function anchorsHistory(dir, dataBranch) {
  const rel = `anchors/${dataBranch}.json`;
  anchorsPathFor(dir, dataBranch);
  let log;
  try {
    // Unshallow the custody branch's history if the fetch was shallow.
    log = (await git(dir, ["log", "--format=%H", "--", rel])).stdout.trim();
  } catch {
    return [];
  }
  const out = [];
  for (const commit of log ? log.split("\n") : []) {
    let text;
    try {
      text = (await git(dir, ["show", `${commit}:${rel}`])).stdout;
    } catch {
      out.push({ commit, deleted: true, startedAt: null, generation: 0, heads: {} });
      continue;
    }
    let v = null;
    try {
      v = JSON.parse(text);
    } catch {}
    const heads = {};
    if (v?.heads && typeof v.heads === "object" && !Array.isArray(v.heads)) {
      for (const [s, h] of Object.entries(v.heads)) if (Number.isSafeInteger(h?.seq)) heads[s] = h.seq;
    }
    out.push({ commit, deleted: false, startedAt: typeof v?.started_at === "string" ? v.started_at : null, generation: Number.isSafeInteger(v?.generation) ? v.generation : 0, heads });
  }
  return out;
}

// The rollback guard (docs/INTERFACES.md, minGeneration), from the custody
// branch's own history rather than run records (which data-repository
// writers could forge): the current file must belong to the newest custody
// period the history shows (a restart starts a new one), must not be dated
// in the future, and is checked with minGeneration = the highest generation
// ever committed in its period, and no stream's anchor may be behind (or
// missing from) the furthest one any version of that period held, whatever
// its generation says. Returns { ok, reason, detail, minGeneration,
// everExisted, periodStarts } (periodStarts: every custody start the history
// shows, oldest first, for the weekly report).
export function historyGuard(history, current, { nowMs = Date.now(), toleranceMs = 120_000 } = {}) {
  const versions = history.filter((h) => !h.deleted);
  const everExisted = history.length > 0;
  const periods = versions.map((h) => h.startedAt).filter((s) => s && Date.parse(s) <= nowMs + toleranceMs);
  const periodStarts = [...new Set(periods)].sort();
  if (!versions.length || !current?.started) return { ok: true, minGeneration: undefined, everExisted, periodStarts };
  const newest = periodStarts.at(-1) || null;
  const bad = (detail) => ({ ok: false, reason: "CUSTODY_ROLLED_BACK", detail, everExisted, periodStarts });
  if (!current.startedAt) return bad("the anchors file has no custody start time, but the custody branch's history has earlier versions: it isn't one this runner wrote; find the current one");
  if (Date.parse(current.startedAt) > nowMs + toleranceMs) return bad(`the anchors file says custody started ${current.startedAt}, in the future`);
  if (newest && current.startedAt < newest) return bad(`the anchors file is from a custody period that started ${current.startedAt}, but the custody branch already has one that started ${newest}: an older copy was put back; find the current one in the branch's history`);
  const same = versions.filter((h) => h.startedAt === current.startedAt);
  const furthest = {};
  for (const h of same) for (const [s, seq] of Object.entries(h.heads || {})) furthest[s] = Math.max(furthest[s] ?? -1, seq);
  const heads = current.heads || {};
  for (const [s, seq] of Object.entries(furthest)) {
    const now = heads[s]?.seq;
    if (!Number.isSafeInteger(now)) return bad(`the anchors file has no anchor for stream ${s}, but the custody branch already anchored it at #${seq} in this custody period: an older or edited copy was put back`);
    if (now < seq) return bad(`the anchors file anchors stream ${s} at #${now}, but the custody branch already anchored it at #${seq} in this custody period: an older or edited copy was put back`);
  }
  const minGeneration = Math.max(0, ...same.map((h) => h.generation));
  return { ok: true, minGeneration: minGeneration || undefined, everExisted, periodStarts };
}
