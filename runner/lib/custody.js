// runner/lib/custody.js: the tamper check every writing job runs
// (docs/INTERFACES.md, checkAndAdvanceAnchors). The anchors live on this
// tools repository's protected `custody` branch, one file per data branch
// (runner/lib/custody-branch.js). A job never starts custody over by itself:
// a missing anchors file with records in the data repository fails the job
// (NO_ANCHORS_FILE) until an Owner runs the "Restart tamper-check custody"
// workflow (runner/custody.js --restart). Only an empty data repository
// starts custody without it, since there is nothing yet to vouch for.
//
// The rollback guard comes from the custody branch's own history (which only
// grows): a file committed back to an older copy, or from an older custody
// period, fails loudly (CUSTODY_ROLLED_BACK). Run records also carry the
// check's generation, for the record only.

import { access, rename, rm, writeFile } from "node:fs/promises";
import { loadAnchorFile, acceptHistory, CLOCK_TOLERANCE_MS } from "../../core/shared/index.js";
import { checkOnCustodyBranch, anchorsHistory, historyGuard } from "./custody-branch.js";
import { md } from "./summary.js";

// Check (and move forward) the anchors for `dataBranch` on the custody
// branch checked out at `dir`. Returns { ok, error, reason, commits, note,
// anchors, generation, started_at, covered_through, unreviewed, pushed }.
//   restart: a person restarting custody (runner/custody.js --restart):
//   anchors that are missing, can't be read (BAD_ANCHORS_FILE) or fail the
//   check, the rollback guard included, are moved aside (kept on the branch)
//   and custody starts from now. Commits and reused request IDs a person
//   accepted earlier are carried into the new file (from the old file, or
//   the newest readable version in the branch's history). A failure that
//   says nothing about the anchors (the fetch failed, unpublished work, a
//   lost lock) never restarts anything.
//   accept: { commits, duplicates, reason }: a person accepting
//   data-repository commits, or records reusing a request ID, that the check
//   refuses (core acceptHistory). Recorded in the anchors file, with the
//   reason, before the check runs (with restart: in the new file).
//   checkOptions: { acknowledge, acknowledgeStreams, resetCheckTime }, passed
//   to the check (core checkAndAdvanceAnchors), for a person only.
export const RESTARTABLE = ["NO_ANCHORS_FILE", "BAD_ANCHORS_FILE", "CUSTODY_ROLLED_BACK", "UNANCHORED_STREAM", "CHECK_FAILED"];

export async function custodyCheck(core, { dir, dataBranch, restart = false, label, accept = null, checkOptions = {} }) {
  let restarted = false;
  let replaced = null;
  let replacedReason = null;
  let carried = 0;
  const hasAccept = Boolean(accept && ((accept.commits || []).length || (accept.duplicates || []).length));
  const r = await checkOnCustodyBranch({
    dir,
    dataBranch,
    message: label ? `Anchors for ${dataBranch} after ${label}` : undefined,
    check: async (file, { fallback }) => {
      replaced = null;
      carried = 0;
      const exists = await access(file).then(() => true, () => false);
      let before = null;
      let unreadable = null;
      try {
        before = await loadAnchorFile(file);
      } catch (err) {
        unreadable = err?.message || String(err);
      }
      let out;
      const own = await anchorsHistory(dir, dataBranch);
      if (unreadable) {
        out = { ok: false, reason: "BAD_ANCHORS_FILE", detail: `${fallback ? "main's" : `anchors/${dataBranch}.json on the custody branch`} can't be read (${unreadable}); it isn't one this runner wrote` };
      } else if (fallback && own.length) {
        // This branch had a file of its own once: a deleted file is a
        // missing file, not a reason to borrow main's.
        out = { ok: false, reason: "NO_ANCHORS_FILE", detail: `anchors/${dataBranch}.json was deleted from the custody branch` };
      } else if (hasAccept && !restart && (fallback || !before.started)) {
        // Nothing of this branch's own to record the decision in (a copy of
        // main's would be thrown away): start custody with it instead.
        out = { ok: false, reason: "NO_ANCHORS_FILE", detail: `${dataBranch} has no anchors of its own to record accepted commits in; tick "restart" along with them` };
      } else {
        const guard = historyGuard(fallback ? await anchorsHistory(dir, "main") : own, before, { toleranceMs: CLOCK_TOLERANCE_MS });
        if (!guard.ok) out = { ok: false, reason: guard.reason, detail: guard.detail, generation: before.generation };
        else {
          // (A file not started yet gets the decision in the restart below.)
          if (hasAccept && before.started) await acceptHistory(file, { commits: accept.commits || [], duplicates: accept.duplicates || [], reason: accept.reason });
          out = await core.custody(file, { minGeneration: guard.minGeneration, ...checkOptions });
        }
      }
      if (out.ok && fallback && newStreams(out).length) {
        out = { ok: false, reason: "CHECK_FAILED", check: { problems: newStreams(out).map((w) => `${w.detail || "a stream"} (main's anchors don't name it)`) } };
      }
      if (!out.ok && restart && RESTARTABLE.includes(out.reason)) {
        const failed = out;
        // What people accepted before carries over (never from main's file).
        const keep = !fallback ? acceptedFrom(before, own) : { commits: [], duplicates: [] };
        if (exists && !fallback) {
          replaced = `${file.replace(/\.json$/, "")}.replaced-${Date.now()}.json`;
          await rename(file, replaced);
        } else if (exists) {
          await rm(file, { force: true });
        }
        if (keep.commits.length || keep.duplicates.length) {
          await writeFile(file, `${JSON.stringify({ custody: 1, started_at: new Date().toISOString(), generation: 0, heads: {}, unreviewed: [], accepted_commits: keep.commits, accepted_duplicates: keep.duplicates })}\n`);
          carried = keep.commits.length + keep.duplicates.length;
        }
        if (hasAccept) await acceptHistory(file, { commits: accept.commits || [], duplicates: accept.duplicates || [], reason: accept.reason, startCustody: true });
        out = await core.custody(file, { initialize: true, ...checkOptions });
        if (out.ok) {
          restarted = true;
          replacedReason = failed.reason;
        } else {
          // Nothing is published from a failed restart: put the old file back.
          await rm(file, { force: true });
          if (replaced) await rename(replaced, file);
          replaced = null;
          carried = 0;
          out = { ...out, detail: `the restart failed too: ${out.detail || out.reason}` };
        }
      }
      return out;
    },
    extraFiles: () => (replaced ? [replaced] : []),
  });
  if (!r.ok) return { ok: false, error: custodyError(r, { fallback: r.fallback }), reason: r.reason, commits: Array.isArray(r.commits) ? r.commits : [], generation: r.generation ?? null };
  const notes = [];
  if (restarted) notes.push(`Custody was restarted from the data repository's current state${replaced ? ` (the old anchors failed: ${replacedReason}; they were kept beside the new file on the custody branch)` : ` (${replacedReason})`}${carried ? `; ${carried} earlier acceptance(s) of commits or reused request IDs were carried over` : ""}. Anything changed in its history before now can no longer be detected; say so in the next weekly report.`);
  else if (restart) notes.push("The anchors passed the check, so nothing was restarted.");
  else if (r.initialized) notes.push("No anchors yet, and the data repository has no records: custody starts now.");
  else if (r.fallback) notes.push("This branch had no anchors of its own yet; main's current anchors were used and still fit.");
  if (r.unreviewed?.length) notes.push(`${r.unreviewed.length} record warning(s) wait for an Owner's review (late publication or clock problems): the weekly report lists them; acknowledge them with "Restart tamper-check custody" once looked at.`);
  const after = await loadAnchorFile(r.file);
  return {
    ok: true,
    note: notes.join(" "),
    anchors: r.anchors,
    generation: r.generation ?? null,
    started_at: after.startedAt ?? null,
    covered_through: r.covered_through ?? null,
    unreviewed: r.unreviewed || [],
    pushed: r.pushed,
  };
}

// The acceptances to keep across a restart: from the current file if it can
// be read, else from the newest version in the branch's history that has
// any (an unreadable or deleted file loses no decision a person made).
function acceptedFrom(before, history) {
  const okC = (c) => c && typeof c.commit === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(c.commit) && typeof c.reason === "string";
  const okD = (d) => d && typeof d.stream === "string" && Number.isInteger(d.seq) && d.seq >= 0 && typeof d.reason === "string";
  if (before?.started && (before.acceptedCommits.length || before.acceptedDuplicates.length)) return { commits: before.acceptedCommits, duplicates: before.acceptedDuplicates };
  const v = history.find((h) => h.accepted && (h.accepted.commits.length || h.accepted.duplicates.length));
  return v ? { commits: v.accepted.commits.filter(okC), duplicates: v.accepted.duplicates.filter(okD) } : { commits: [], duplicates: [] };
}

// A read-only chain check against `anchors` (the weekly report), treating
// what a person accepted (`accepted`: { commits: [sha], duplicates:
// [{stream, seq}] } from the anchors file) as warnings, exactly as the daily
// check does.
export async function verifyAgainstAnchors(store, { anchors = null, accepted = null } = {}) {
  if (accepted) {
    store.backend?.acceptCommits?.(accepted.commits || []);
    store.backend?.acceptDuplicates?.(accepted.duplicates || []);
  }
  const raw = await store.verifyAll(anchors ? { anchors } : {});
  const dups = accepted?.duplicates || [];
  const dupOk = (p) => p?.kind === "duplicate_request" && dups.some((d) => d.stream === p.stream && d.seq === p.seq);
  if (!raw.problems?.some(dupOk)) return raw;
  const problems = raw.problems.filter((p) => !dupOk(p));
  return { ...raw, ok: problems.length === 0, problems, warnings: [...(raw.warnings || []), ...raw.problems.filter(dupOk).map((p) => ({ ...p, kind: "accepted_duplicate" }))] };
}

// What run records carry about the check that let them be written.
export function custodyDetails(c) {
  return c && c.ok ? { custody_generation: c.generation, custody_started_at: c.started_at } : {};
}

export function newStreams(r) {
  return (r?.check?.warnings || []).filter((w) => w?.kind === "new_stream");
}

export function custodyError(r, { fallback = false } = {}) {
  const problems = (r.check?.problems || []).slice(0, 5).map(problemText);
  // Main's anchors not fitting test-ledger is expected once the two diverge;
  // any other failure (records never pushed, a lock, an error) is reported
  // as itself.
  if (fallback && r.reason === "CHECK_FAILED") {
    return `test-ledger has no tamper-check anchors of its own, and main's (used in their place) don't fit it (${r.reason}${problems.length ? `: ${problems.join("; ")}` : ""}). That is expected once test runs and main have diverged, and is not a sign of tampering by itself. Run "Restart tamper-check custody" for test-ledger with "restart" ticked (docs/automation.md).`;
  }
  const how =
    r.reason === "BAD_ANCHORS_FILE"
      ? " Look at the custody branch's history for the commit that wrote it, then run the \"Restart tamper-check custody\" workflow with \"restart\" ticked (docs/automation.md)."
      : r.reason === "NO_ANCHORS_FILE"
      ? " The anchors file is missing from the custody branch. Check the data repository's history, then run the \"Restart tamper-check custody\" workflow (docs/automation.md)."
      : r.reason === "CUSTODY_ROLLED_BACK"
        ? " The custody branch holds an older anchors file than runs have already seen: look at the custody branch's history for the commit that put it back."
        : "";
  return `the data repository failed its tamper check (${r.reason}${r.detail ? `: ${r.detail}` : ""})${problems.length ? `: ${problems.join("; ")}` : ""}.${how}`;
}

// One problem from store.verifyAll, as text.
export function problemText(p) {
  if (!p || typeof p !== "object") return String(p);
  if (p.message) return p.message;
  return [p.kind || p.code, p.stream ? `stream ${p.stream}` : null, Number.isInteger(p.seq) ? `#${p.seq}` : null, p.detail].filter(Boolean).join(", ") || JSON.stringify(p);
}

// Tells the workflow the check passed (an older pinned release that doesn't
// print it fails the step loudly instead of skipping the check).
export function markCustodyOk(appendFile) {
  if (process.env.GITHUB_OUTPUT) appendFile(process.env.GITHUB_OUTPUT, "custody_ok=true\n");
}

// The anchors (stream heads: sequence numbers and fingerprints, no record
// content) for the run page: a second copy outside the custody branch that
// an Owner can compare by hand (GitHub keeps run pages for 90 days by
// default).
export function anchorsMarkdown(anchors, { generation } = {}) {
  const heads = anchors && typeof anchors === "object" && anchors.heads && typeof anchors.heads === "object" ? anchors.heads : anchors;
  const rows = Object.entries(heads || {}).filter(([, h]) => h && typeof h === "object" && "seq" in h);
  if (!rows.length) return "";
  return [
    "",
    `<details><summary>Tamper-check anchors after this job${Number.isSafeInteger(generation) ? ` (generation ${generation})` : ""}</summary>`,
    "",
    "| Stream | Seq | Fingerprint |",
    "|---|---|---|",
    ...rows.map(([s, h]) => `| ${md(s, 80)} | ${Number(h.seq)} | ${md(h.fingerprint, 80)} |`),
    "",
    "</details>",
    "",
  ].join("\n");
}
