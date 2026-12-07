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

import { access, rename, rm } from "node:fs/promises";
import { loadAnchorFile, acceptHistory, CLOCK_TOLERANCE_MS } from "../../core/shared/index.js";
import { checkOnCustodyBranch, anchorsHistory, historyGuard } from "./custody-branch.js";
import { md } from "./summary.js";

// Check (and move forward) the anchors for `dataBranch` on the custody
// branch checked out at `dir`. Returns { ok, error, note, anchors, generation,
// started_at, covered_through, unreviewed, pushed }.
//   restart: a person restarting custody (runner/custody.js --restart):
//   anchors that are missing or fail any check, the rollback guard included,
//   are moved aside (kept on the branch) and custody starts from now. An
//   anchors file that can't be read at all (BAD_ANCHORS_FILE) is replaced
//   the same way.
//   accept: { commits, reason }: a person accepting data-repository commits
//   the check refuses (core acceptHistory: an edit made in the GitHub web
//   editor and reverted, for example). Recorded in the anchors file, with the
//   reason, before the check runs. A restart can't help there: it is the
//   data repository's history the check refuses, not the anchors.
export async function custodyCheck(core, { dir, dataBranch, restart = false, label, accept = null }) {
  let restarted = false;
  let replaced = null;
  let replacedReason = null;
  const r = await checkOnCustodyBranch({
    dir,
    dataBranch,
    message: label ? `Anchors for ${dataBranch} after ${label}` : undefined,
    check: async (file, { fallback }) => {
      replaced = null;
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
      } else {
        const guard = historyGuard(fallback ? await anchorsHistory(dir, "main") : own, before, { toleranceMs: CLOCK_TOLERANCE_MS });
        if (!guard.ok) out = { ok: false, reason: guard.reason, detail: guard.detail, generation: before.generation };
        else {
          if (accept) await acceptHistory(file, { commits: accept.commits, reason: accept.reason });
          out = await core.custody(file, { minGeneration: guard.minGeneration });
        }
      }
      if (out.ok && fallback && newStreams(out).length) {
        out = { ok: false, reason: "CHECK_FAILED", check: { problems: newStreams(out).map((w) => `${w.detail || "a stream"} (main's anchors don't name it)`) } };
      }
      if (!out.ok && restart && out.reason !== "UNPUBLISHED" && out.reason !== "LOCK_LOST") {
        const failedReason = out.reason;
        if (exists && !fallback) {
          replaced = `${file.replace(/\.json$/, "")}.replaced-${Date.now()}.json`;
          await rename(file, replaced);
        } else if (exists) {
          await rm(file, { force: true });
        }
        out = await core.custody(file, { initialize: true });
        if (out.ok) {
          restarted = true;
          replacedReason = failedReason;
        }
      }
      return out;
    },
    extraFiles: () => (replaced ? [replaced] : []),
  });
  if (!r.ok) return { ok: false, error: custodyError(r, { fallback: r.fallback }), reason: r.reason, generation: r.generation ?? null };
  const notes = [];
  if (restarted) notes.push(`Custody was restarted from the data repository's current state${replaced ? ` (the old anchors failed: ${replacedReason}; they were kept beside the new file on the custody branch)` : ` (${replacedReason})`}. Anything changed in its history before now can no longer be detected; say so in the next weekly report.`);
  else if (restart) notes.push("The anchors passed the check, so nothing was restarted.");
  else if (r.initialized) notes.push("No anchors yet, and the data repository has no records: custody starts now.");
  else if (r.fallback) notes.push("This branch had no anchors of its own yet; main's current anchors were used and still fit.");
  if (r.unreviewed?.length) notes.push(`${r.unreviewed.length} record warning(s) wait for an Owner's review (late publication or clock problems; \`integrity doctor\` lists them).`);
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
