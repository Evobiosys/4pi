// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// wait_job: pure helpers for wait-job-extension.ts (jobs live in ~/.pi/wait-jobs/<id>/{job.json,status,announced}).
import { readdirSync, readFileSync, existsSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export interface Progress { baseDone: number; baseT: number; done: number; total: number; t: number }
export interface Job { id: string; label: string; resume: string; session: string; created: number; etaMin?: number; progress?: Progress; done?: boolean; state: "running" | "done" | "failed"; detail: string; announced: boolean }

// progress.json is written by `wait_job.sh progress <id> <done> <total>`: first call = base point, later calls = latest point
function readProgress(path: string): Progress | undefined {
  try {
    const p = JSON.parse(readFileSync(path, "utf8")); const n = [p.base_done, p.base_t, p.done, p.total, p.t];
    return n.every((x) => Number.isFinite(x)) ? { baseDone: p.base_done, baseT: p.base_t, done: p.done, total: p.total, t: p.t } : undefined;
  } catch { return undefined; }
}
export function readJobs(dir: string, session: string): Job[] {
  let ids: string[] = [];
  try { ids = readdirSync(dir); } catch { return []; }
  const out: Job[] = [];
  for (const id of ids) {
    try {
      const j = JSON.parse(readFileSync(join(dir, id, "job.json"), "utf8"));
      if (j.session !== session) continue;
      let state: Job["state"] = "running", detail = "";
      try { detail = readFileSync(join(dir, id, "status"), "utf8").trim(); state = detail.startsWith("done") ? "done" : "failed"; } catch { /* still running */ }
      out.push({ progress: readProgress(join(dir, id, "progress.json")), id: j.id, label: j.label, resume: j.resume, session: j.session, created: j.created, etaMin: j.eta_min, done: j.done_action === "done", state, detail, announced: existsSync(join(dir, id, "announced")) });
    } catch { /* not a job dir */ }
  }
  return out;
}
export const markAnnounced = (dir: string, id: string) => writeFileSync(join(dir, id, "announced"), String(Date.now()));
const short = (t: string, n = 45) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
// short on purpose: the full instructions sit in job.json and come out of `wait_job.sh brief <id>`
export const pasteLine = (j: Job) => `Wait job ${j.id} ${j.state === "done" ? "finished" : "FAILED"}: run ~/.pi/scripts/wait_job.sh brief ${j.id} and follow it`;
const clock = (sec: number) => { const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), r = sec % 60; const p = (n: number) => String(n).padStart(2, "0"); return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`; };
// live countdown: from real progress (rate since the base point, minus the time since the last update); else the registered estimate
const left = (j: Job, now: number) => {
  const p = j.progress, s = now / 1000;
  if (p && p.total > 0 && p.done >= p.total) return `${clock(0)} left (live ${p.done}/${p.total})`;
  if (p && p.total > 0 && p.done > p.baseDone && p.t > p.baseT) {
    const perItem = (p.t - p.baseT) / (p.done - p.baseDone);
    return `${clock(Math.max(0, Math.round((p.total - p.done) * perItem - (s - p.t))))} left (live ${p.done}/${p.total})`;
  }
  if (!j.etaMin) return "no estimate";
  const sec = Math.round(j.etaMin * 60 - (s - j.created)), tag = p ? " (fixed estimate)" : "";
  return sec >= 0 ? `${clock(sec)} left${tag}` : `${clock(-sec)} over estimate${tag}`;
};
// plain-language explanation shown when the user clicks the widget line (file ~/.pi/wait-jobs/<id>/explain.txt, opened by the OSC 8 link)
export const explainText = (j: Job) => [
  `What is this line?  "${j.label}"`, "",
  "A background job runs on its own (here: on a remote machine, or wherever the label says). This session is NOT working and costs no tokens while it waits.",
  `Counter: "${Math.floor((Date.now() / 1000 - j.created) / 60)} min" = time since the job was registered; "~N min left" = live from the job's progress file when it reports one, else the estimate given at registration${j.etaMin ? ` (${j.etaMin} min)` : ""}.`,
  '"Ends by itself": nothing for you to do. A 5-second file check (no model tokens) sees the job finish, shows a notice, and wakes this session with one message.',
  "If nothing happens after the job should be done: paste the second line (\"Wait job … run wait_job.sh brief …\") into the input box.", "",
  "What the session does when the job ends:", j.resume, "",
  `Job id: ${j.id}   List all jobs: ~/.pi/scripts/wait_job.sh status   Collapse/expand the widget: /wait`, ""].join("\n");
export const explainPath = (dir: string, id: string) => join(dir, id, "explain.txt");
// click target of "End it now": a .command file macOS opens in Terminal; it ends the wait, then closes its own window by tty
export const endPath = (dir: string, id: string) => join(dir, id, "end_now.command");
export const endScript = (id: string) => `#!/bin/bash\n~/.pi/scripts/wait_job.sh end ${id}\nt=$(tty)\n(sleep 1; osascript -e "tell application \\"Terminal\\" to repeat with w in windows\ntry\nif (tty of selected tab of w) is \\"$t\\" then close w\nend try\nend repeat" >/dev/null 2>&1) &\n`;
export const writeExplain = (dir: string, j: Job) => {
  writeFileSync(explainPath(dir, j.id), explainText(j));
  writeFileSync(endPath(dir, j.id), endScript(j.id)); chmodSync(endPath(dir, j.id), 0o755);
};
const link = (path: string, text: string) => `\x1b]8;;${pathToFileURL(path).href}\x1b\\${text}\x1b]8;;\x1b\\`;
export const purple = (lines: string[]): string[] => lines.map((l) => `\x1b[38;5;141m${l}\x1b[39m`);
// expanded (default): title + estimate + paste line; collapsed (/wait): title only
export const widgetLines = (running: Job[], now: number, expanded = true, dir?: string): string[] =>
  running.flatMap((j) => [`${dir ? link(explainPath(dir, j.id), "🕰️") : "🕰️"} ${short(j.label)} · ${Math.floor((now / 1000 - j.created) / 60)} min${expanded ? ` · ${left(j, now)}` : ""} · ends by itself${expanded ? "" : " (/wait to expand)"}${dir ? ` · ${link(endPath(dir, j.id), "\x1b[4mEnd it now\x1b[24m")}` : ""}`,
    ...(expanded ? ["   if nothing happens, paste:", `   run ~/.pi/scripts/wait_job.sh brief ${j.id}`] : [])]);
