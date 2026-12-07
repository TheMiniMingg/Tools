// runner/lib/custody.js: the tamper check the arm and settle jobs run
// (docs/INTERFACES.md, anchor custody). The anchors live in the tools
// repository's Actions cache. A job never starts custody over by itself: a
// missing anchors file with records in the data repository fails the job
// (NO_ANCHORS_FILE) until an Owner runs the "Restart tamper-check custody"
// workflow (runner/custody.js). Only an empty data repository starts custody
// without it, since there is nothing yet to vouch for.

import { md } from "./summary.js";

// Before anything is written. Returns { ok, error, note }.
export async function checkBefore(core, file) {
  const r = await core.custody(file);
  if (r.ok) return { ok: true, note: r.initialized ? "No anchors yet, and the data repository has no records: custody starts now." : "", anchors: r.anchors };
  const problems = (r.check?.problems || []).slice(0, 5).map((p) => p?.message || p?.code || JSON.stringify(p));
  const how = r.reason === "NO_ANCHORS_FILE" ? " The anchors are missing from the Actions cache. Check the data repository's history, then run the \"Restart tamper-check custody\" workflow (docs/automation.md)." : "";
  return { ok: false, error: `the data repository failed its tamper check (${r.reason}${r.detail ? `: ${r.detail}` : ""})${problems.length ? `: ${problems.join("; ")}` : ""}.${how}` };
}

// After the job's own records are published, so the saved anchors cover
// them (a later rewrite of today's records is then caught by the next job).
export async function advanceAfter(core, file) {
  const r = await core.custody(file);
  if (r.ok) return { ok: true, anchors: r.anchors };
  return { ok: false, error: `the anchors could not be moved past this job's records (${r.reason}${r.detail ? `: ${r.detail}` : ""})` };
}

// The anchors (stream heads: sequence numbers and fingerprints, no record
// content) for the run page, a second copy outside the Actions cache that an
// Owner can restore from (GitHub keeps run pages for 90 days by default).
export function anchorsMarkdown(anchors) {
  const rows = Object.entries(anchors || {});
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
