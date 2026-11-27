// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// wait-job: tracks long background jobs registered with ~/.pi/scripts/wait_job.sh.
//   running → 🕰️ in the window title (event wait-job:state) + a widget line above the input with the pastable resume line
//   ended   → chat notice + one user message ("Wait job … finished/FAILED") that wakes the session: the agent reports the result
// A 5 s file poll costs zero model tokens until a job ends; jobs that ended while the session was closed are announced at start.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJobs, markAnnounced, pasteLine, widgetLines, writeExplain, purple } from "./wait_job.ts";

const DIR = process.env.WAIT_JOBS_DIR ?? join(homedir(), ".pi", "wait-jobs");
export default function (pi: ExtensionAPI) {
  let timer: NodeJS.Timeout | undefined, clockTimer: NodeJS.Timeout | undefined, ctxRef: any, expanded = true, shown: any[] = [];
  const sid = (ctx: any) => { try { return ctx.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || ""; } catch { return process.env.PI_SESSION_ID || ""; } };
  function tick() {
    const ctx = ctxRef; if (!ctx) return;
    const jobs = readJobs(DIR, sid(ctx));
    const running = jobs.filter((j) => j.state === "running"); shown = running;
    try { ctx.ui.setWidget("wait-job", running.length ? (running.forEach((j) => { try { writeExplain(DIR, j); } catch { /* job dir gone */ } }), purple(widgetLines(running, Date.now(), expanded, DIR))) : undefined, { position: "above" }); } catch { return; }
    pi.events.emit("wait-job:state", { waiting: running.length });
    for (const j of jobs.filter((x) => x.state !== "running" && !x.announced)) {
      markAnnounced(DIR, j.id);
      ctx.ui.notify(`${j.state === "done" ? "✅" : "❌"} "${j.label}" ${j.state}`, j.state === "done" ? "info" : "error");
      pi.sendMessage({ customType: "wait-job-end", content: pasteLine(j), display: true, details: { id: j.id } }, { deliverAs: "followUp", triggerTurn: true });
    }
  }
  // 1 s redraw of the countdown from the cached job list; the 5 s tick re-reads the files
  function redraw() { try { if (ctxRef && shown.length) ctxRef.ui.setWidget("wait-job", purple(widgetLines(shown, Date.now(), expanded, DIR)), { position: "above" }); } catch { /* ui gone */ } }
  // system-made wake-up, not typed by the user: purple, own label, so it never looks like a paste
  pi.registerMessageRenderer("wait-job-end", (message: any, { outputPad }: any, theme: any) => {
    const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
    box.addChild(new Text(purple(["🕰️ automatic (wait job, not typed by you): " + String(message.content ?? "")])[0], 0, 0));
    return box;
  });
  // While a job runs, every turn carries one section: answer normally, wait line first and last (ultra focus shows only first line + final report). Zero tokens when no job runs.
  pi.on("before_agent_start", async (event: any) => {
    try {
      const ctx = ctxRef; if (!ctx) return;
      const running = readJobs(DIR, sid(ctx)).filter((j) => j.state === "running"); if (!running.length) return;
      const names = running.map((j) => j.label.replace(/\s+/g, " ").slice(0, 60)).join("; ");
      event.systemPromptOptions.sections["wait-job"] = `A wait job runs for this session (${names}). It never blocks you: answer the user's messages normally. First line of the reply: "🕰️ Wait job running: <label>" (the user wants to see it even in ultra focus). Last line of the reply: "🕰️ wait job running: <label>".`;
    } catch { /* never break a turn */ }
  });
  pi.registerCommand("wait", { description: "Expand/collapse the wait-job widget (estimate + paste line)", handler: async () => { expanded = !expanded; tick(); } });
  pi.on("session_start", async (_e, ctx) => { ctxRef = ctx; timer ??= setInterval(tick, 5000); clockTimer ??= setInterval(redraw, 1000); tick(); });
  pi.on("session_shutdown", async () => { if (timer) clearInterval(timer); timer = undefined; if (clockTimer) clearInterval(clockTimer); clockTimer = undefined; pi.events.emit("wait-job:state", { waiting: 0 }); });
}
