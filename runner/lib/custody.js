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
import { STREAM_RE } from "../../core/shared/envelope.js";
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
// UNANCHORED_STREAM is not restarted: "acknowledge streams" is its fix, and
// it keeps the late-publication judgement a restart can only approximate.
export const RESTARTABLE = ["NO_ANCHORS_FILE", "BAD_ANCHORS_FILE", "CUSTODY_ROLLED_BACK", "CHECK_FAILED"];

export async function custodyCheck(core, { dir, dataBranch, restart = false, label, accept = null, checkOptions = {} }) {
  let restarted = false;
  let replaced = null;
  let replacedReason = null;
  let carried = 0;
  let carriedUnreviewed = 0;
  let lateFound = 0;
  const hasAccept = Boolean(accept && ((accept.commits || []).length || (accept.duplicates || []).length));
  const r = await checkOnCustodyBranch({
    dir,
    dataBranch,
    message: label ? `Anchors for ${dataBranch} after ${label}` : undefined,
    check: async (file, { fallback }) => {
      replaced = null;
      carried = 0;
      carriedUnreviewed = 0;
      lateFound = 0;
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
        const bad = guard.ok ? await requestProblem(core, before, { accept, checkOptions }) : null;
        if (!guard.ok) out = { ok: false, reason: guard.reason, detail: guard.detail, generation: before.generation };
        else if (bad) out = { ok: false, reason: "BAD_REQUEST", detail: bad };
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
        // What people accepted, and warnings still waiting for review, carry
        // over: from this branch's own file or history, never from main's.
        const keep = !fallback ? carriedFrom(before, own) : own.length ? carriedFrom(null, own) : carriedFrom(null, []);
        // Records that reached the data repository after the last check
        // before the restart but are dated before it: published late. A
        // restart can't judge them by itself, so they are listed for review.
        // (Fetch first, so records published since are judged too; a fetch
        // the store refuses is left to the restart's own check.)
        await core.store.sync?.().catch(() => {});
        const late = await lateSince(core.store, keep);
        const seen = new Set(keep.unreviewed.map((u) => `${u.stream}#${u.seq}#${u.kind}`));
        keep.unreviewed = [...keep.unreviewed, ...late.filter((u) => !seen.has(`${u.stream}#${u.seq}#${u.kind}`))];
        const badRequest = await requestProblem(core, { unreviewed: keep.unreviewed, heads: {} }, { accept, checkOptions: { ...checkOptions, acknowledgeStreams: [] } });
        if (badRequest) return { ok: false, reason: "BAD_REQUEST", detail: badRequest };
        if (exists && !fallback) {
          replaced = `${file.replace(/\.json$/, "")}.replaced-${Date.now()}.json`;
          await rename(file, replaced);
        } else if (exists) {
          await rm(file, { force: true });
        }
        if (keep.commits.length || keep.duplicates.length || keep.unreviewed.length || keep.newestAt) {
          // newest_at too: records older than it were judged in the old
          // period, so their clock warnings aren't raised again.
          await writeFile(file, `${JSON.stringify({ custody: 1, started_at: new Date().toISOString(), generation: 0, ...(keep.newestAt ? { newest_at: keep.newestAt } : {}), heads: {}, unreviewed: keep.unreviewed, accepted_commits: keep.commits, accepted_duplicates: keep.duplicates })}\n`);
          carried = keep.commits.length + keep.duplicates.length;
          carriedUnreviewed = keep.unreviewed.length;
          lateFound = late.length;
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
          carriedUnreviewed = 0;
          lateFound = 0;
          out = { ...out, detail: `the restart failed too: ${out.detail || out.reason}` };
        }
      }
      return out;
    },
    extraFiles: () => (replaced ? [replaced] : []),
  });
  if (!r.ok) return { ok: false, error: custodyError(r, { fallback: r.fallback && !restart }), reason: r.reason, commits: Array.isArray(r.commits) ? r.commits : [], generation: r.generation ?? null, unsaved: Boolean(r.unsaved), pushed: Boolean(r.pushed) };
  const notes = [];
  if (restarted) notes.push(`Custody was restarted from the data repository's current state${replaced ? ` (the old anchors failed: ${replacedReason}; they were kept beside the new file on the custody branch)` : ` (${replacedReason})`}${carried ? `; ${carried} earlier acceptance(s) of commits or reused request IDs were carried over` : ""}${carriedUnreviewed ? `; ${carriedUnreviewed} record warning(s) wait for review in the new file${lateFound ? `, ${lateFound} of them records published late since the last check before the restart` : ""}` : ""}. Anything changed in its history before now can no longer be detected; say so in the next weekly report.`);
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

// What a restart keeps: acceptances, warnings still waiting for review and
// newest_at, from the current file if it can be read, else from the newest
// version in the branch's history that has any (an unreadable or deleted
// file loses no decision a person made, and no warning nobody looked at).
function carriedFrom(before, history) {
  const okC = (c) => c && typeof c.commit === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(c.commit) && typeof c.reason === "string";
  const okD = (d) => d && typeof d.stream === "string" && STREAM_RE.test(d.stream) && Number.isInteger(d.seq) && d.seq >= 0 && typeof d.reason === "string";
  const okU = (u) => u && typeof u.stream === "string" && STREAM_RE.test(u.stream) && Number.isInteger(u.seq) && u.seq >= 0 && typeof u.kind === "string";
  const iso = (t) => (typeof t === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(t) && Number.isFinite(Date.parse(t)) ? t : null);
  if (before?.started) return { commits: [...before.acceptedCommits], duplicates: [...before.acceptedDuplicates], unreviewed: [...before.unreviewed], newestAt: iso(before.newestAt), checkedAt: iso(before.checkedAt), heads: Object.fromEntries(Object.entries(before.heads || {}).map(([st, h]) => [st, h.seq])) };
  const v = history.find((h) => !h.deleted && h.accepted);
  if (!v) return { commits: [], duplicates: [], unreviewed: [], newestAt: null, checkedAt: null, heads: {} };
  return { commits: v.accepted.commits.filter(okC), duplicates: v.accepted.duplicates.filter(okD), unreviewed: (v.unreviewed || []).filter(okU), newestAt: iso(v.newestAt), checkedAt: iso(v.checkedAt), heads: { ...(v.heads || {}) } };
}

// Records past the old anchors (every record of a stream they don't name)
// dated more than the clock tolerance before the old file's last check:
// they reached the data repository after that check although dated before
// it. Nothing is judged without an old check time (a check time ahead of
// this clock isn't used).
async function lateSince(store, { heads, checkedAt }, nowMs = Date.now()) {
  if (!checkedAt || Date.parse(checkedAt) > nowMs + CLOCK_TOLERANCE_MS) return [];
  const limit = Date.parse(checkedAt) - CLOCK_TOLERANCE_MS;
  const out = [];
  for (const entry of await store.streams()) {
    const st = typeof entry === "string" ? entry : entry?.stream;
    if (!st) continue;
    for (let q = Number.isSafeInteger(heads[st]) ? heads[st] + 1 : 0; ; q++) {
      const rec = await store.get(st, q).catch(() => null);
      if (!rec) break;
      if (Date.parse(rec.written_at) < limit) out.push({ stream: st, seq: q, kind: "late_publish", detail: `${st}#${q} is dated ${rec.written_at}, before the last check before the custody restart (${checkedAt}), which did not see it: it was published late, or its writer's clock was behind` });
    }
  }
  return out;
}

// A by-hand request that matches nothing (a typo would otherwise become a
// standing pre-approval): every reused request ID accepted must be a record
// that exists, every warning acknowledged must be waiting for review, and
// every stream acknowledged must exist and be missing from the anchors.
async function requestProblem(core, before, { accept, checkOptions }) {
  const dups = accept?.duplicates || [];
  if (dups.length) {
    for (const d of dups) {
      if (!(await core.store.get(d.stream, d.seq).catch(() => null))) return `there is no record ${d.stream}#${d.seq} to accept`;
    }
    const v = await core.store.verifyAll();
    for (const d of dups) {
      if (!(v.problems || []).some((p) => p?.kind === "duplicate_request" && p.stream === d.stream && p.seq === d.seq)) return `${d.stream}#${d.seq} doesn't reuse a request ID (only a record the check reports as duplicate_request can be accepted)`;
    }
  }
  const waiting = before.unreviewed || [];
  for (const a of checkOptions.acknowledge || []) {
    const hit = waiting.some((u) => u.stream === a.stream && (a.through !== undefined ? u.seq <= a.through : u.seq === a.seq));
    if (!hit) return `nothing waits for review at ${a.stream}#${a.through !== undefined ? ".." + a.through : a.seq}`;
  }
  const names = checkOptions.acknowledgeStreams || [];
  if (names.length) {
    const streams = new Set((await core.store.streams()).map((x) => (typeof x === "string" ? x : x?.stream)));
    for (const n of names) {
      if (!streams.has(n)) return `there is no stream ${n} in the data repository`;
      if (before.heads?.[n]) return `stream ${n} is already in the anchors`;
    }
  }
  return null;
}

// A read-only chain check against `anchors` (the weekly report), treating
// what a person accepted (`accepted`: { commits: [sha], duplicates:
// [{stream, seq}] } from the anchors file) as warnings, and applying the
// daily check's own refusals (core checkAndAdvanceAnchors): records with an
// anchors file that never started (NO_ANCHORS_FILE), and a stream missing
// from the anchors whose first record is older than the newest anchored one
// (UNANCHORED_STREAM). `file`: the loaded anchors file ({ started, newestAt }),
// or null when there is none.
export async function verifyAgainstAnchors(store, { anchors = null, accepted = null, file = null, nowMs = Date.now() } = {}) {
  if (accepted) {
    store.backend?.acceptCommits?.(accepted.commits || []);
    store.backend?.acceptDuplicates?.(accepted.duplicates || []);
  }
  const raw = await store.verifyAll(anchors ? { anchors } : {});
  const dups = accepted?.duplicates || [];
  const dupOk = (p) => p?.kind === "duplicate_request" && dups.some((d) => d.stream === p.stream && d.seq === p.seq);
  const problems = (raw.problems || []).filter((p) => !dupOk(p));
  const warnings = [...(raw.warnings || []), ...(raw.problems || []).filter(dupOk).map((p) => ({ ...p, kind: "accepted_duplicate" }))];
  if (file) {
    const withRecords = (raw.streams || []).filter((v) => v.head).map((v) => v.stream);
    if (!file.started && withRecords.length) {
      problems.push({ kind: "NO_ANCHORS_FILE", message: "the anchors file on the custody branch holds no anchors, but the data repository has records (the daily jobs fail with NO_ANCHORS_FILE)" });
    } else if (file.started) {
      const heads = anchors || {};
      let newest = file.newestAt ? Date.parse(file.newestAt) : 0;
      for (const [st, h] of Object.entries(heads)) {
        const r = await store.get(st, h.seq).catch(() => null);
        const t = r ? Date.parse(r.written_at) : 0;
        if (t <= nowMs + CLOCK_TOLERANCE_MS) newest = Math.max(newest, t);
      }
      for (const st of withRecords) {
        if (heads[st]) continue;
        const first = await store.get(st, 0).catch(() => null);
        if (first && Date.parse(first.written_at) < newest - CLOCK_TOLERANCE_MS) {
          problems.push({ kind: "UNANCHORED_STREAM", stream: st, message: `stream ${st} is not in the anchors but its first record (${first.written_at}) is older than the newest anchored record (${new Date(newest).toISOString()}) (the daily jobs fail with UNANCHORED_STREAM)` });
        }
      }
    }
  }
  return { ...raw, ok: problems.length === 0, problems, warnings };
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
  if (r.reason === "BAD_REQUEST") return `nothing was recorded: ${r.detail}. Check what you typed against the failed run's page.`;
  const historyHint = r.reason === "CHECK_FAILED" && (Array.isArray(r.commits) && r.commits.length || /history|commit [0-9a-f]{7}/i.test(`${r.detail || ""}${JSON.stringify(r.check?.problems || [])}`)) ? ' Run "Restart tamper-check custody" with nothing ticked: its page lists the commits by full id and says what to do.' : "";
  const how =
    historyHint ||
    (r.reason === "BAD_ANCHORS_FILE"
      ? " Look at the custody branch's history for the commit that wrote it, then run the \"Restart tamper-check custody\" workflow with \"restart\" ticked (docs/automation.md)."
      : r.reason === "NO_ANCHORS_FILE"
      ? " The anchors file is missing from the custody branch. Check the data repository's history, then run the \"Restart tamper-check custody\" workflow (docs/automation.md)."
      : r.reason === "CUSTODY_ROLLED_BACK"
        ? " The custody branch holds an older anchors file than runs have already seen: look at the custody branch's history for the commit that put it back."
        : "");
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
