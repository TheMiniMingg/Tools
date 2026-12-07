// runner/lib/custody.js: the tamper check the arm and settle jobs run
// (docs/INTERFACES.md, anchor custody). The anchors live in the tools
// repository's Actions cache. A job never starts custody over by itself: a
// missing anchors file with records in the data repository fails the job
// (NO_ANCHORS_FILE) until an Owner runs the "Restart tamper-check custody"
// workflow (runner/custody.js). Only an empty data repository starts custody
// without it, since there is nothing yet to vouch for.

import { md } from "./summary.js";

// Before anything is written. Returns { ok, error, note }.
// `fallback`: the anchors came from main's cache entry because this branch
// (test-ledger) has none of its own. They fit only while test-ledger still
// holds everything main had anchored; once the branches have diverged a
// failure means "restart test-ledger", not tampering.
export async function checkBefore(core, file, { fallback = false } = {}) {
  const r = await core.custody(file);
  // With main's anchors standing in, a stream they don't name can't be
  // checked at all: treat it as a failed check (restart test-ledger), not a
  // pass that would then save unchecked anchors as test-ledger's own.
  if (r.ok && fallback && newStreams(r).length) return { ok: false, error: custodyError({ reason: "CHECK_FAILED", check: { problems: newStreams(r).map((w) => `${w.detail || "a stream"} (main's anchors don't name it)`) } }, { fallback }) };
  if (r.ok) return { ok: true, note: r.initialized ? "No anchors yet, and the data repository has no records: custody starts now." : fallback ? "This branch has no anchors of its own yet; main's anchors were used and still fit." : "", anchors: r.anchors };
  return { ok: false, error: custodyError(r, { fallback }) };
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
    return `test-ledger has no tamper-check anchors of its own, and main's (used in their place) no longer fit it (${r.reason}${problems.length ? `: ${problems.join("; ")}` : ""}). That is expected once test runs and main have diverged, and is not a sign of tampering by itself. Run "Restart tamper-check custody" for test-ledger with "restart" ticked (docs/automation.md).`;
  }
  const how = r.reason === "NO_ANCHORS_FILE" ? " The anchors are missing from the Actions cache. Check the data repository's history, then run the \"Restart tamper-check custody\" workflow (docs/automation.md)." : "";
  return `the data repository failed its tamper check (${r.reason}${r.detail ? `: ${r.detail}` : ""})${problems.length ? `: ${problems.join("; ")}` : ""}.${how}`;
}

// One problem from store.verifyAll, as text.
export function problemText(p) {
  if (!p || typeof p !== "object") return String(p);
  if (p.message) return p.message;
  return [p.kind || p.code, p.stream ? `stream ${p.stream}` : null, Number.isInteger(p.seq) ? `#${p.seq}` : null, p.detail].filter(Boolean).join(", ") || JSON.stringify(p);
}

// Tells the workflow the check passed, so it saves the anchors; after a
// failed check nothing is saved (a fallback or stale set must not become
// this branch's newest entry, or undo a restart).
export function markCustodyOk(appendFile) {
  if (process.env.GITHUB_OUTPUT) appendFile(process.env.GITHUB_OUTPUT, "custody_ok=true\n");
}

// After the job's own records are published, so the saved anchors cover
// them (a later rewrite of today's records is then caught by the next job).
export async function advanceAfter(core, file) {
  const r = await core.custody(file);
  // With main's anchors standing in, a stream they don't name can't be
  // checked at all: treat it as a failed check (restart test-ledger), not a
  // pass that would then save unchecked anchors as test-ledger's own.
  if (r.ok && fallback && newStreams(r).length) return { ok: false, error: custodyError({ reason: "CHECK_FAILED", check: { problems: newStreams(r).map((w) => `${w.detail || "a stream"} (main's anchors don't name it)`) } }, { fallback }) };
  if (r.ok) return { ok: true, anchors: r.anchors };
  return { ok: false, error: `the anchors could not be moved past this job's records (${r.reason}${r.detail ? `: ${r.detail}` : ""})` };
}

// The anchors (stream heads: sequence numbers and fingerprints, no record
// content) for the run page: a second copy outside the Actions cache that an
// Owner can compare by hand (GitHub keeps run pages for 90 days by default).
export function anchorsMarkdown(anchors) {
  // The core may wrap the heads ({ custody, started_at, heads }).
  const heads = anchors && typeof anchors === "object" && anchors.heads && typeof anchors.heads === "object" ? anchors.heads : anchors;
  const rows = Object.entries(heads || {}).filter(([, h]) => h && typeof h === "object" && "seq" in h);
  if (!rows.length) return "";
  return [
    "",
    "<details><summary>Tamper-check anchors after this job</summary>",
    "",
    "| Stream | Seq | Fingerprint |",
    "|---|---|---|",
    ...rows.map(([s, h]) => `| ${md(s, 80)} | ${Number(h.seq)} | ${md(h.fingerprint, 80)} |`),
    "",
    "</details>",
    "",
  ].join("\n");
}
