// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// Pure logic of chips-report-extension.ts (harness report protocol v1, Desktop Chips): pi session flags -> work|wait|ask|clear,
// off switch, reporter args, debounce. Mirrors the states window-title-extension.ts shows in the Terminal title.
import { homedir } from "node:os";
import { join } from "node:path";

export type ChipsState = "work" | "wait" | "ask" | "clear";
export const OFF_FILE = join(homedir(), ".pi", "state", "chips-report.off");

// question box open (title "❓ ") or an unanswered ❗ decision line while idle (title "❗ ") -> ask; a running turn -> work
export function chipsState(f: { working: boolean; asking: boolean; decision: boolean }): Exclude<ChipsState, "clear"> {
  if (f.asking) return "ask";
  if (f.working) return "work";
  return f.decision ? "ask" : "wait";
}

export const hasDecisionLine = (txt: string): boolean => /^\s*(?:- )?❗/m.test(txt);   // same test as window-title-extension scanReply

export function reporterArgs(state: ChipsState, pid: number): string[] {
  return state === "clear" ? ["clear", "--harness", "pi"] : [state, "--harness", "pi", "--pid", String(pid)];
}

export const reportOff = (env: Record<string, string | undefined>, exists: (p: string) => boolean): boolean =>
  env.DESKTOPCHIPS_REPORT === "0" || exists(OFF_FILE);

// Trailing debounce + dedupe: a state flicker inside delayMs sends nothing; the same state is never resent (the script's heartbeat loop refreshes it).
export function makeReporter(o: { run: (s: ChipsState) => void; delayMs?: number; setTimer?: (f: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void }) {
  const delay = o.delayMs ?? 300, setT = o.setTimer ?? ((f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; }), clrT = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  let sent: ChipsState | undefined, want: ChipsState | undefined, timer: unknown = null;
  const send = (s: ChipsState) => { if (s !== sent) { sent = s; o.run(s); } };
  const cancel = () => { if (timer !== null) { clrT(timer); timer = null; } };
  return {
    set(s: ChipsState) { want = s; cancel(); if (s === sent) return; timer = setT(() => { timer = null; send(want!); }, delay); },
    flush(s: ChipsState) { cancel(); want = s; send(s); },
    last: () => sent,
  };
}

// Only the interactive top-level session reports (review6): a subagent is a `pi -p` child on the same controlling tty, so it would
// resolve the parent's Terminal window; its wait/clear would overwrite the parent's work dot and stop the parent's heartbeat loop.
export const reportsHere = (mode: string | undefined, env: Record<string, string | undefined>): boolean =>
  mode === "tui" && !(Number(env.PI_SUBAGENT_DEPTH || 0) > 0);
