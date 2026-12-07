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

import { access, readFile, rename, rm, writeFile } from "node:fs/promises";
import { loadAnchorFile, acceptHistory, canonicalize, CLOCK_TOLERANCE_MS, SETTLE_MS } from "../../core/shared/index.js";
import { STREAM_RE } from "../../core/shared/envelope.js";
import { checkOnCustodyBranch, anchorsHistory, historyGuard } from "./custody-branch.js";
import { receiptProblems, acceptLost as acceptLostReceipts } from "./receipts.js";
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
//   checkOptions: { acknowledge, acknowledgeStreams, resetCheckTime, dropAttempts }, passed
//   to the check (core checkAndAdvanceAnchors), for a person only.
// UNANCHORED_STREAM is not restarted: "acknowledge streams" is its fix, and
// it keeps the late-publication judgement a restart can only approximate.
export const RESTARTABLE = ["NO_ANCHORS_FILE", "BAD_ANCHORS_FILE", "CUSTODY_ROLLED_BACK", "CHECK_FAILED"];

// openWindow: a commit window's close (ISO), from the capture job; see
// settleWindows below.
// acceptLost: { entries: [{ stream, seq }], reason }: receipted records a
// person accepts as lost from the data repository (receipts.js).
export async function custodyCheck(core, { dir, dataBranch, restart = false, label, accept = null, acceptLost = null, checkOptions = {}, openWindow = null, nowMs = () => Date.now() }) {
  let lostFile = null;
  let partialNotes = [];
  let windowsChanged = false;
  let windowNote = null;
  let restarted = false;
  let replaced = null;
  let replacedReason = null;
  let carried = 0;
  let carriedUnreviewed = 0;
  let lateFound = 0;
  let lostFound = 0;
  const hasAccept = Boolean(accept && ((accept.commits || []).length || (accept.duplicates || []).length));
  // A restart lists records it finds published late for review; an
  // acknowledgement given in the same run would clear them unseen. Review
  // first, acknowledge in a later run.
  if (restart && ((checkOptions.acknowledge || []).length || (checkOptions.acknowledgeStreams || []).length || checkOptions.dropAttempts)) {
    return { ok: false, reason: "BAD_REQUEST", error: custodyError({ reason: "BAD_REQUEST", detail: "acknowledging or dropping refused-check evidence can't be combined with a restart (the restart may list new warnings, which must be looked at first); restart first, then acknowledge in a separate run" }), commits: [], generation: null, unsaved: false, pushed: false };
  }
  const r = await checkOnCustodyBranch({
    dir,
    dataBranch,
    message: label ? `Anchors for ${dataBranch} after ${label}` : undefined,
    check: async (file, { fallback }) => {
      replaced = null;
      partialNotes = [];
      carried = 0;
      carriedUnreviewed = 0;
      lateFound = 0;
      lostFound = 0;
      windowsChanged = false;
      windowNote = null;
      const exists = await access(file).then(() => true, () => false);
      let before = null;
      let unreadable = null;
      try {
        before = await loadAnchorFile(file);
      } catch (err) {
        unreadable = err?.message || String(err);
      }
      let out;
      // The day's commit window is recorded before the check, so even a
      // refused check keeps it (it is pushed with the refusal).
      try {
        if (openWindow && !fallback) windowsChanged = (await recordWindow(file, openWindow)) || windowsChanged;
      } catch (err) {
        return { ok: false, reason: "BAD_WINDOWS_FILE", detail: err?.message || String(err) };
      }
      const own = await anchorsHistory(dir, dataBranch);
      // Every record a job receipted must still be in the data repository as
      // receipted, anchored yet or not. Nothing else (a restart included)
      // gets past this; a person accepts lost records by name.
      lostFile = null;
      // Fetch first: a checkout behind the remote would show the other arm's
      // just-receipted records as missing. A fetch that failed for the
      // network is a check that couldn't run (tried again); one the store
      // refused (a rewritten history) is left to the check below, and the
      // receipts are judged once it passes.
      let fetched = true;
      try {
        await core.store.sync?.();
      } catch (err) {
        fetched = false;
        if (!/HISTORY|REFUSED|REWRIT|INCOMING|BAD_COMMIT|FORMAT|VERIFY/i.test(`${err?.code || ""} ${err?.name || ""} ${err?.message || ""}`)) return { ok: false, reason: "SYNC_FAILED", detail: `the data repository couldn't be fetched (${err?.message || err})` };
      }
      let lost = [];
      try {
        if (acceptLost?.entries?.length) lostFile = await acceptLostReceipts(core.store, dir, dataBranch, acceptLost.entries, acceptLost.reason);
        if (fetched) lost = await receiptProblems(core.store, dir, dataBranch);
      } catch (err) {
        return { ok: false, reason: "BAD_REQUEST", detail: err?.message || String(err) };
      }
      if (lost.length) {
        out = { ok: false, reason: "RECEIPTED_RECORD_LOST", detail: `${lost.length} record(s) that jobs wrote and receipted on the custody branch are missing from the data repository or different now`, check: { problems: lost } };
      } else if (unreadable) {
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
          if (out.ok && !fallback) {
            const w = await settleWindows(core.store, { file, prevHeads: headSeqs(before.heads), prevCheckedAt: before.checkedAt, out });
            windowsChanged = w.changed || windowsChanged;
            windowNote = w.note;
          }
        }
      }
      if (out.ok && fallback && newStreams(out).length) {
        out = { ok: false, reason: "CHECK_FAILED", check: { problems: newStreams(out).map((w) => `${w.detail || "a stream"} (main's anchors don't name it)`) } };
      }
      // Evidence from refused checks that records were removed since (or
      // that a refused check couldn't record all it saw) is reviewed and
      // dropped by hand ("drop attempts"), never wiped by a restart.
      const attemptProblem = !out.ok && (out.check?.problems || []).some((p) => p?.kind === "attempt_head_lost" || p?.kind === "attempt_partial");
      if (!out.ok && restart && attemptProblem) {
        out = { ...out, detail: `${out.detail ? `${out.detail}; ` : ""}a restart can't clear refused-check evidence (attempt_head_lost or attempt_partial): look at what removed or hid those records, then run "Restart tamper-check custody" with "drop attempts" ticked and "restart" unticked` };
      } else if (!out.ok && restart && RESTARTABLE.includes(out.reason)) {
        const failed = out;
        // What people accepted, and warnings still waiting for review, carry
        // over: from this branch's own file or history, never from main's.
        const keep = !fallback ? carriedFrom(before, own) : own.length ? carriedFrom(null, own) : carriedFrom(null, []);
        // test-ledger starting from main's anchors: main's newest record time
        // carries over, so records newer than it still get their clock
        // checks (main's check time doesn't: test-ledger's own records were
        // never due at main's checks).
        if (fallback && !own.length && before?.started && !keep.newestAt) keep.newestAt = before.newestAt ?? null;
        // Records that reached the data repository after the last check
        // before the restart but are dated before it: published late. A
        // restart can't judge them by itself, so they are listed for review.
        // (Fetch first, so records published since are judged too; a fetch
        // the store refuses is left to the restart's own check.)
        await core.store.sync?.().catch(() => {});
        const late = await lateSince(core.store, keep);
        // Records the old anchors (or a refused check) named that are gone or
        // different now: removed before the restart.
        for (const [st, q] of Object.entries(keep.heads)) {
          const rec = await core.store.get(st, q).catch(() => null);
          const fp = keep.headFps?.[st];
          if (!rec || (fp && rec.fingerprint !== fp)) late.push({ stream: st, seq: q, kind: "lost_before_restart", detail: `${st}#${q}, which the anchors before the restart named, is ${rec ? "now a different record" : "gone"}: records were removed or rewritten before the restart` });
        }
        // And every head a refused check saw (its evidence isn't carried into
        // the new file, so it becomes a warning to review instead).
        for (const a of keep.attempts || []) {
          for (const [st, h] of Object.entries(a?.heads || {})) {
            if (!STREAM_RE.test(st) || !Number.isSafeInteger(h?.seq)) continue;
            const rec = await core.store.get(st, h.seq).catch(() => null);
            if (!rec || (typeof h.fingerprint === "string" && rec.fingerprint !== h.fingerprint)) {
              if (!late.some((u) => u.stream === st && u.seq === h.seq && u.kind === "lost_before_restart")) late.push({ stream: st, seq: h.seq, kind: "lost_before_restart", detail: `${st}#${h.seq}, which a refused check at ${a.at} saw, is ${rec ? "now a different record" : "gone"}: records were removed or rewritten before the restart` });
            }
          }
          if (a?.partial) partialNotes.push(`a refused check at ${String(a.at).slice(0, 30)} couldn't record all it saw (${String(a.partial).slice(0, 200)}); review the data repository's history from then`);
        }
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
          lateFound = late.filter((u) => u.kind !== "lost_before_restart").length;
          lostFound = late.length - lateFound;
        }
        if (hasAccept) await acceptHistory(file, { commits: accept.commits || [], duplicates: accept.duplicates || [], reason: accept.reason, startCustody: true });
        out = await core.custody(file, { initialize: true, ...checkOptions });
        if (out.ok) {
          restarted = true;
          replacedReason = failed.reason;
          if (!fallback || own.length) {
            const w = await settleWindows(core.store, { file, prevHeads: keep.heads, prevCheckedAt: keep.checkedAt, out });
            windowsChanged = w.changed || windowsChanged;
            windowNote = w.note;
          }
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
    extraFiles: (file) => [...(replaced ? [replaced] : []), ...(windowsChanged ? [windowsPathFor(file)] : []), ...(lostFile ? [lostFile] : [])],
  });
  if (!r.ok) return { ok: false, error: custodyError(r, { fallback: r.fallback && !restart }), reason: r.reason, commits: Array.isArray(r.commits) ? r.commits : [], generation: r.generation ?? null, unsaved: Boolean(r.unsaved), pushed: Boolean(r.pushed) };
  const notes = [];
  if (windowNote) notes.push(windowNote);
  if (restarted) notes.push(`Custody was restarted from the data repository's current state${replaced ? ` (the old anchors failed: ${replacedReason}; they were kept beside the new file on the custody branch)` : ` (${replacedReason})`}${carried ? `; ${carried} earlier acceptance(s) of commits or reused request IDs were carried over` : ""}${carriedUnreviewed ? `; ${carriedUnreviewed} record warning(s) wait for review in the new file${lateFound ? `, ${lateFound} of them records published late since the last check before the restart` : ""}${lostFound ? `, ${lostFound} of them records that were removed or rewritten before the restart (lost_before_restart)` : ""}` : ""}. Anything changed in its history before now can no longer be detected; say so in the next weekly report.`);
  else if (restart) notes.push("The anchors passed the check, so nothing was restarted.");
  else if (r.initialized) notes.push("No anchors yet, and the data repository has no records: custody starts now.");
  else if (r.fallback) notes.push("This branch had no anchors of its own yet; main's current anchors were used and still fit.");
  if (restarted && partialNotes.length) notes.push(`Before the restart, ${partialNotes.join("; ")}.`);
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

// What a restart keeps: acceptances, warnings still waiting for review,
// heads, newest_at and checked_at, from the current file if it can be read
// AND from the newest version of the newest custody period in the branch's
// history, merged (an unreadable, deleted or put-back file loses no
// decision a person made, and no warning nobody looked at).
function carriedFrom(before, history) {
  const okC = (c) => c && typeof c.commit === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(c.commit) && typeof c.reason === "string";
  const okD = (d) => d && typeof d.stream === "string" && STREAM_RE.test(d.stream) && Number.isInteger(d.seq) && d.seq >= 0 && typeof d.reason === "string";
  const okU = (u) => u && typeof u.stream === "string" && STREAM_RE.test(u.stream) && Number.isInteger(u.seq) && u.seq >= 0 && typeof u.kind === "string";
  const iso = (t) => (typeof t === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(t) && Number.isFinite(Date.parse(t)) ? t : null);
  const fromFile = before?.started ? { commits: [...before.acceptedCommits], duplicates: [...before.acceptedDuplicates], unreviewed: [...before.unreviewed], newestAt: iso(before.newestAt), checkedAt: iso(before.checkedAt), heads: Object.fromEntries(Object.entries(before.heads || {}).map(([st, h]) => [st, h.seq])), headFps: Object.fromEntries(Object.entries(before.heads || {}).map(([st, h]) => [st, h.fingerprint])), attempts: [...(before.attempts || [])] } : null;
  // The newest version (highest generation) of the custody period most
  // recently introduced on the branch (by commit order): after an older copy
  // was put back, the current file is not the latest word.
  const live = history.filter((h) => !h.deleted && h.accepted);
  let best = null;
  const dated = live.filter((h) => h.startedAt);
  if (dated.length) {
    const firstSeen = new Map();
    [...dated].reverse().forEach((h, i) => {
      if (!firstSeen.has(h.startedAt)) firstSeen.set(h.startedAt, i);
    });
    const newestPeriod = [...firstSeen.entries()].sort((a, b) => b[1] - a[1])[0][0];
    best = dated.filter((h) => h.startedAt === newestPeriod).sort((a, b) => (b.generation ?? 0) - (a.generation ?? 0))[0];
  } else best = live[0] || null;
  const fromHist = best ? { commits: best.accepted.commits.filter(okC), duplicates: best.accepted.duplicates.filter(okD), unreviewed: (best.unreviewed || []).filter(okU), newestAt: iso(best.newestAt), checkedAt: iso(best.checkedAt), heads: { ...(best.heads || {}) }, headFps: { ...(best.headFps || {}) }, attempts: [...(best.attempts || [])] } : null;
  const parts = [fromFile, fromHist].filter(Boolean);
  if (!parts.length) return { commits: [], duplicates: [], unreviewed: [], newestAt: null, checkedAt: null, heads: {}, headFps: {}, attempts: [] };
  // Both, merged: every acceptance and every warning either holds, the
  // furthest heads, the latest times.
  const uniq = (list, key) => [...new Map(list.map((x) => [key(x), x])).values()];
  const latest = (a, b) => (!a ? b : !b ? a : Date.parse(a) >= Date.parse(b) ? a : b);
  const heads = {};
  const headFps = {};
  for (const p of parts) {
    for (const [st, q] of Object.entries(p.heads)) {
      if (!Number.isSafeInteger(q) || q < (heads[st] ?? -1)) continue;
      if (q > (heads[st] ?? -1)) delete headFps[st];
      heads[st] = q;
      if (typeof p.headFps?.[st] === "string") headFps[st] = p.headFps[st];
    }
  }
  return {
    headFps,
    attempts: uniq(parts.flatMap((p) => p.attempts || []), (a) => `${a.at}#${JSON.stringify(a.heads ?? {})}#${a.partial ?? ""}`),
    commits: uniq(parts.flatMap((p) => p.commits), (c) => c.commit),
    duplicates: uniq(parts.flatMap((p) => p.duplicates), (d) => `${d.stream}#${d.seq}`),
    unreviewed: uniq(parts.flatMap((p) => p.unreviewed), (u) => `${u.stream}#${u.seq}#${u.kind}`),
    newestAt: parts.map((p) => p.newestAt).reduce(latest, null),
    checkedAt: parts.map((p) => p.checkedAt).reduce(latest, null),
    heads,
  };
}

// Commit windows waiting for their settle check, kept beside the anchors
// file on the custody branch (anchors/<branch>.windows.json; the core
// rewrites the anchors file with its own fields only). The capture job, the
// arms and the settle check open a window (its close); the first check that
// passes from close + SETTLE_MS on closes it. A check that passes within
// SETTLE_MARGIN_MS of close + SETTLE_MS closed it on time. Any later one
// can't prove that a record dated inside the window was published in time
// (it may have arrived after close + SETTLE_MS, while no check ran), so
// every record past the anchors it started from, dated from the previous
// check (older ones are the core's late_publish) to the close, waits for an
// Owner's review as late_unjudged. The weekly report lists windows still
// open after their deadline.
export const SETTLE_MARGIN_MS = 10 * 60_000;
export const windowsPathFor = (anchorsFile) => anchorsFile.replace(/\.json$/, ".windows.json");
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export async function readWindows(anchorsFile) {
  let text;
  try {
    text = await readFile(windowsPathFor(anchorsFile), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const v = JSON.parse(text);
  if (!v || !Array.isArray(v.open) || !v.open.every((w) => w && typeof w.close === "string" && ISO_RE.test(w.close))) throw new Error(`${windowsPathFor(anchorsFile)} isn't one this runner wrote`);
  return v.open;
}

export const headSeqs = (heads) => Object.fromEntries(Object.entries(heads || {}).filter(([, h]) => Number.isSafeInteger(h?.seq)).map(([st, h]) => [st, h.seq]));

// Adds a window (its close) to the open list. Returns whether it changed.
async function recordWindow(file, close) {
  let open = [];
  try {
    open = await readWindows(file);
  } catch (err) {
    // An unreadable windows file isn't replaced silently: the check stops
    // (a person looks at the custody branch's history for what wrote it,
    // then deletes or repairs the file there).
    throw new Error(`${windowsPathFor(file).split("/").slice(-2).join("/")} on the custody branch can't be read (${err?.message || err}); look at the custody branch's history for what wrote it, then repair or delete it there (the commit windows it named must then be judged by hand)`);
  }
  if (!ISO_RE.test(close) || open.some((w) => w.close === close)) return false;
  open.push({ close });
  await writeFile(windowsPathFor(file), `${JSON.stringify({ open })}\n`);
  return true;
}

// After a passing check (`out`, the core's result): every open window this
// check covers (covered_through at or after its close) is closed, on time if
// the check fetched within SETTLE_MARGIN_MS of close + SETTLE_MS, otherwise
// late, and then every record past the anchors the check started from,
// dated from the previous check (minus SETTLE_MS) to the close, waits for an
// Owner's review as late_unjudged.
async function settleWindows(store, { file, prevHeads, prevCheckedAt, out }) {
  let open = [];
  let unreadable = null;
  try {
    open = await readWindows(file);
  } catch (err) {
    unreadable = err?.message || String(err);
  }
  const checkedMs = Date.parse(out?.checked_at ?? "");
  const coveredMs = Date.parse(out?.covered_through ?? "");
  const keep = [];
  const late = [];
  for (const w of open) {
    const c = Date.parse(w.close);
    if (!Number.isFinite(coveredMs) || !Number.isFinite(checkedMs) || coveredMs < c) keep.push(w);
    else if (checkedMs > c + SETTLE_MS + SETTLE_MARGIN_MS) late.push(w);
  }
  const flagged = [];
  if (late.length) {
    const from = prevCheckedAt && Number.isFinite(Date.parse(prevCheckedAt)) ? Date.parse(prevCheckedAt) - SETTLE_MS : -Infinity;
    const until = Math.max(...late.map((w) => Date.parse(w.close))) + CLOCK_TOLERANCE_MS;
    for (const entry of await store.streams()) {
      const st = typeof entry === "string" ? entry : entry?.stream;
      if (!st) continue;
      for (let q = Number.isSafeInteger(prevHeads[st]) ? prevHeads[st] + 1 : 0; ; q++) {
        const rec = await store.get(st, q).catch(() => null);
        if (!rec) break;
        const t = Date.parse(rec.written_at);
        if (t >= from && t <= until) flagged.push({ stream: st, seq: q, kind: "late_unjudged", detail: `${st}#${q} (dated ${rec.written_at}) is dated inside a commit window (closed ${late.map((w) => w.close).join(", ")}) whose settle check didn't run on time, so whether it was published in time can't be proven` });
      }
    }
  }
  if (flagged.length) {
    const cur = JSON.parse(await readFile(file, "utf8"));
    const key = (u) => `${u.stream}#${u.seq}#${u.kind}`;
    const have = new Set((cur.unreviewed || []).map(key));
    cur.unreviewed = [...(cur.unreviewed || []), ...flagged.filter((u) => !have.has(key(u)))].sort((a, b) => (a.stream < b.stream ? -1 : a.stream > b.stream ? 1 : a.seq - b.seq));
    await writeFile(file, `${canonicalize(cur)}\n`);
  }
  const changed = keep.length !== open.length || Boolean(unreadable);
  if (changed) await writeFile(windowsPathFor(file), `${JSON.stringify({ open: keep })}\n`);
  const notes = [];
  if (unreadable) notes.push(`The list of commit windows waiting for their settle check couldn't be read (${unreadable}); it was started again.`);
  if (late.length) notes.push(`No check ran on time after the commit window(s) closing ${late.map((w) => w.close).join(", ")} had settled, so ${flagged.length} record(s) dated inside them wait for an Owner's review (late_unjudged): look at when each reached the data repository, then acknowledge them.`);
  return { changed, note: notes.join(" ") || null };
}

// Records past the old anchors (every record of a stream they don't name)
// dated more than SETTLE_MS before the old file's last check (or before a
// refused check after it that didn't see them):
// they reached the data repository after that check although dated before
// it. Nothing is judged without an old check time (a check time ahead of
// this clock isn't used).
export async function lateSince(store, { heads, checkedAt, attempts = [] }, nowMs = Date.now()) {
  // Each judgement: records past `seen` dated before `limit`. The last
  // check's time against the anchors, and each refused check's time
  // against the heads it saw (the core's own rule; a refused check that
  // couldn't record everything it saw sends every record past the anchors
  // dated before it to review).
  const judges = [];
  if (checkedAt && Date.parse(checkedAt) <= nowMs + CLOCK_TOLERANCE_MS) judges.push({ limit: Date.parse(checkedAt) - SETTLE_MS, seen: heads, at: checkedAt, kind: "late_publish", what: "the last check before the custody restart" });
  for (const a of attempts) {
    const at = Date.parse(a?.at ?? "");
    if (!Number.isFinite(at) || at > nowMs + CLOCK_TOLERANCE_MS) continue;
    const seen = { ...heads };
    if (!a.partial) for (const [st, h] of Object.entries(a.heads || {})) if (Number.isSafeInteger(h?.seq)) seen[st] = Math.max(seen[st] ?? -1, h.seq);
    judges.push({ limit: at - SETTLE_MS, seen, at: a.at, kind: a.partial ? "late_unjudged" : "late_publish", what: a.partial ? "a refused check that couldn't record all it saw" : "a refused check" });
  }
  if (!judges.length) return [];
  const out = [];
  const key = new Set();
  for (const entry of await store.streams()) {
    const st = typeof entry === "string" ? entry : entry?.stream;
    if (!st) continue;
    for (let q = Number.isSafeInteger(heads[st]) ? heads[st] + 1 : 0; ; q++) {
      const rec = await store.get(st, q).catch(() => null);
      if (!rec) break;
      const t = Date.parse(rec.written_at);
      for (const j of judges) {
        if (q <= (j.seen[st] ?? -1) || !(t < j.limit)) continue;
        const k = `${st}#${q}#${j.kind}`;
        if (key.has(k)) continue;
        key.add(k);
        out.push({ stream: st, seq: q, kind: j.kind, detail: `${st}#${q} is dated ${rec.written_at}, before ${j.what} (${j.at}), which did not see it: it was published late, or its writer's clock was behind` });
      }
    }
  }
  return out;
}

// A by-hand request that matches nothing (a typo would otherwise become a
// standing pre-approval): every reused request ID accepted must be a record
// that exists, every warning acknowledged must be waiting for review, and
// every stream acknowledged must exist and be missing from the anchors.
async function requestProblem(core, before, { accept, checkOptions }) {
  if (checkOptions.dropAttempts && !(before.attempts || []).length) return "there is no refused-check evidence to drop";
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
    return `test-ledger has no tamper-check anchors of its own, and main's (used in their place) don't fit it (${r.reason}${problems.length ? `: ${problems.join("; ")}` : ""}). That is expected once test runs and main have diverged, but not if records main's anchors name are missing or different on test-ledger (a truncated or rewritten copy of main). Look at test-ledger's history in the data repository first (which commit it branched from, and that the records since are the test runs'), then run "Restart tamper-check custody" for test-ledger with "restart" ticked (docs/automation.md).`;
  }
  if (r.reason === "BAD_REQUEST") return `nothing was recorded: ${r.detail}. Check what you typed against the failed run's page.`;
  const rewound = r.reason === "CHECK_FAILED" && /history_rewritten|truncated/.test(`${r.detail || ""}${JSON.stringify(r.check?.problems || [])}`);
  const historyHint = rewound
    ? ' The data branch was rewound or rewritten (force-pushed or restored). Put the removed commits back if you can (a clone made before the rewrite has them). If they are gone: first accept any receipted records listed as lost ("accept lost" with a reason), then run "Restart tamper-check custody" with "restart" ticked, which lists every record the old anchors named that is gone. "Accept commits" can\'t help: the old commits are no longer in the data repository.'
    : r.reason === "CHECK_FAILED" && (Array.isArray(r.commits) && r.commits.length || /history|commit [0-9a-f]{7}/i.test(`${r.detail || ""}${JSON.stringify(r.check?.problems || [])}`)) ? ' Run "Restart tamper-check custody" with nothing ticked: its page lists the commits by full id and says what to do.' : "";
  const how =
    historyHint ||
    (r.reason === "BAD_ANCHORS_FILE"
      ? " Look at the custody branch's history for the commit that wrote it, then run the \"Restart tamper-check custody\" workflow with \"restart\" ticked (docs/automation.md)."
      : r.reason === "NO_ANCHORS_FILE"
      ? " The anchors file is missing from the custody branch. Check the data repository's history, then run the \"Restart tamper-check custody\" workflow (docs/automation.md)."
      : r.reason === "RECEIPTED_RECORD_LOST"
      ? " Records the jobs wrote were removed or rewritten in the data repository after they were saved. Look at the data repository's history (who pushed what since), put the records back from an earlier commit if you can, and only if they are truly gone run \"Restart tamper-check custody\" with them under \"accept lost\" and a reason; a restart doesn't clear this."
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
