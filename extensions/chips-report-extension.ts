// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// Desktop Chips harness report (protocol v1): tells Desktop Chips whether this pi session works / waits / asks, so the dot of
// its Terminal window tints orange / green / purple. Mirrors the states window-title-extension.ts shows in the title.
// Zero model-context tokens: only pi.on() / pi.events.on() handlers, no tool, no prompt text, nothing appended to the system prompt.
// Calls ~/.pi/scripts/desktopchips_report.sh (copy of tools/harness-report/desktopchips-report) detached; errors swallowed.
// Off: env DESKTOPCHIPS_REPORT=0 or file ~/.pi/state/chips-report.off.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chipsState, hasDecisionLine, makeReporter, reporterArgs, reportOff, reportsHere, type ChipsState } from "./chips_report.ts";

const SCRIPT = join(homedir(), ".pi", "scripts", "desktopchips_report.sh");
const replyText = (m: any): string => typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c: any) => c.text ?? "").join("\n");

export interface Opts { env?: Record<string, string | undefined>; run?: (s: ChipsState) => void; delayMs?: number; setTimer?: (f: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void }

export function install(pi: ExtensionAPI, o: Opts = {}) {
  const run = o.run ?? ((s: ChipsState) => {
    if (reportOff(process.env, existsSync) || !existsSync(SCRIPT)) return;
    try { execFile("sh", [SCRIPT, ...reporterArgs(s, process.pid)], { timeout: 10000 }, () => {}).unref(); } catch { /* swallowed */ }
  });
  const rep = makeReporter({ run, delayMs: o.delayMs, setTimer: o.setTimer, clearTimer: o.clearTimer });
  const flags = { working: false, asking: false, decision: false };
  let live = false;   // set at session_start: interactive TUI, not a subagent (reportsHere)
  const report = () => { if (live) rep.set(chipsState(flags)); };
  const lastDecision = (msgs: any[]) => { const m = [...msgs].reverse().find((x: any) => x?.role === "assistant"); return hasDecisionLine(replyText(m)); };

  pi.on("agent_start", () => { flags.working = true; flags.decision = false; report(); });
  pi.on("agent_end", (e: any) => { try { flags.decision = lastDecision(e.messages ?? []); } catch { flags.decision = false; } });
  pi.on("agent_settled", () => { flags.working = false; flags.asking = false; report(); });
  pi.events.on("question:state", (d: any) => { flags.asking = !!d?.open; report(); });
  pi.on("session_start", (_e: any, ctx: any) => {   // also after /reload: recover the decision flag from the last assistant message
    live = reportsHere(ctx?.mode ?? (ctx?.hasUI ? "tui" : undefined), o.env ?? process.env);
    try {
      const msgs = ctx.sessionManager.getBranch().filter((x: any) => x.type === "message").map((x: any) => x.message);
      flags.decision = lastDecision(msgs);
    } catch { /* fresh session */ }
    report();
  });
  pi.on("session_shutdown", () => { if (live) rep.flush("clear"); live = false; });
  return flags;
}

export default function (pi: ExtensionAPI) { install(pi); }
