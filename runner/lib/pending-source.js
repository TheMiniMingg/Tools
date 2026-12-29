// runner/lib/pending-source.js: which workflow runs' pending receipts are
// trusted (runner/fetch-pending.js). Only a scheduled or by-hand run of this
// repository's forecast or settle workflow, from the default branch, runs
// the workflow files this repository holds; any other run (a pull request's,
// a fork's, another branch's) runs files someone else wrote.
const EVENTS = new Set(["schedule", "workflow_dispatch"]);

export function trustedRun(run, { repo, defaultBranch, workflows }) {
  if (!run || typeof run !== "object") return "not a workflow run";
  if (run.repository?.full_name !== repo) return "not this repository's run";
  if (!workflows.includes(String(run.path || "").replace(/@.*$/, ""))) return "not a forecast or settle workflow run";
  if (!EVENTS.has(run.event)) return `started by ${String(run.event).slice(0, 30)}, not by the schedule or by hand`;
  if (run.head_repository?.full_name !== repo) return "its workflow file came from another repository";
  if (run.head_branch !== defaultBranch) return `ran from branch ${String(run.head_branch).slice(0, 60)}, not ${defaultBranch}`;
  return null;
}

// New York dates a run's pending receipts may carry: from five days before
// it was created (a settle run dates its receipt by trading session) to the
// day it was last updated (a re-run of failed jobs).
const etDate = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
export function runDates(run, now = Date.now()) {
  const created = Date.parse(run.created_at ?? run.run_started_at ?? "");
  const updated = Date.parse(run.updated_at ?? "") || now;
  if (!Number.isFinite(created)) return { date_from: null, date_to: etDate(updated) };
  return { date_from: etDate(created - 5 * 86_400_000), date_to: etDate(Math.max(updated, created)) };
}
