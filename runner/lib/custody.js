// runner/lib/custody.js: the tamper check every writing job runs
// (docs/INTERFACES.md, checkAndAdvanceAnchors). The anchors live on this
// tools repository's protected `custody` branch, one file per data branch
// (runner/lib/custody-branch.js). A job never starts custody over by itself:
// a missing anchors file with records in the data repository fails the job
// (NO_ANCHORS_FILE) until an Owner runs the "Restart tamper-check custody"
// workflow (runner/custody.js --restart). Only an empty data repository
// starts custody without it, since there is nothing yet to vouch for.
//
// Each check's generation is written into the run's records; the next check
// refuses an anchors file older than the newest generation recorded in the
// same custody period (started_at), so a file committed back to an older copy
// fails loudly (CUSTODY_ROLLED_BACK).

import { access } from "node:fs/promises";
import { loadAnchorFile } from "../../core/shared/index.js";
import { checkOnCustodyBranch, recordedCustody } from "./custody-branch.js";
import { md } from "./summary.js";

// Check (and move forward) the anchors for `dataBranch` on the custody
// branch checked out at `dir`. Returns { ok, error, note, anchors, generation,
// started_at, covered_through, unreviewed, pushed }.
//   initialize: a person restarting custody (runner/custody.js --restart).
//   replaceFailed: with initialize, anchors that fail are moved aside first.
export async function custodyCheck(core, { dir, dataBranch, date, restart = false, label }) {
  const seen = await recordedCustody(core.ledger, { to: date });
  let restarted = false;
  let replaced = null;
  const r = await checkOnCustodyBranch({
    dir,
    dataBranch,
    message: label ? `Anchors for ${dataBranch} after ${label}` : undefined,
    check: async (file, { fallback }) => {
      const exists = await access(file).then(() => true, () => false);
      const before = await loadAnchorFile(file);
      // An anchors file from an older custody period than the run records
      // already show: an old copy put back.
      if (!restart && seen.startedAt && before.started && before.startedAt && before.startedAt < seen.startedAt) {
        return { ok: false, reason: "CUSTODY_ROLLED_BACK", detail: `the anchors file's custody started ${before.startedAt}, but runs already recorded custody started ${seen.startedAt}: this is an older copy of the file; find the current one`, generation: before.generation };
      }
      const minGeneration = !restart && seen.startedAt && before.startedAt === seen.startedAt ? seen.generation : undefined;
      let out = await core.custody(file, { minGeneration });
      if (out.ok && fallback && newStreams(out).length) {
        out = { ok: false, reason: "CHECK_FAILED", check: { problems: newStreams(out).map((w) => `${w.detail || "a stream"} (main's anchors don't name it)`) } };
      }
      // A person restarting: failing anchors are moved aside (kept, as
      // evidence, next to the new file) and custody starts from now.
      if (!out.ok && restart && out.reason !== "UNPUBLISHED" && out.reason !== "LOCK_LOST") {
        const failed = out;
        if (exists && !fallback) {
          const { rename } = await import("node:fs/promises");
          replaced = `${file.replace(/\.json$/, "")}.replaced-${Date.now()}.json`;
          await rename(file, replaced);
        } else if (fallback) {
          const { rm } = await import("node:fs/promises");
          await rm(file, { force: true });
        }
        out = await core.custody(file, { initialize: true });
        if (out.ok) {
          restarted = true;
          out.replacedReason = failed.reason;
        }
      }
      return out;
    },
    extraFiles: () => (replaced ? [replaced] : []),
  });
  if (!r.ok) return { ok: false, error: custodyError(r, { fallback: r.fallback }), reason: r.reason, generation: r.generation ?? null };
  const notes = [];
  if (restarted) notes.push(`Custody was restarted from the data repository's current state${r.replacedReason ? ` (the old anchors failed: ${r.replacedReason}; they were kept beside the new file)` : ""}. Anything changed in its history before now can no longer be detected; say so in the next weekly report.`);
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
  if (fallback && (r.reason === "CHECK_FAILED" || r.reason === "NO_ANCHORS_FILE")) {
    return `test-ledger has no tamper-check anchors of its own, and main's (used in their place) don't fit it (${r.reason}${problems.length ? `: ${problems.join("; ")}` : ""}). That is expected once test runs and main have diverged, and is not a sign of tampering by itself. Run "Restart tamper-check custody" for test-ledger with "restart" ticked (docs/automation.md).`;
  }
  const how =
    r.reason === "NO_ANCHORS_FILE"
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
