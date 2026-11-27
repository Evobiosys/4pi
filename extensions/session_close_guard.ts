// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Logic of the session-close guard (extension: session-close-guard-extension.ts): decides at pi's exit whether a detached
// check is needed, spawns it, and words the idle re-raise of paused items. No pi imports: testable with plain node.

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openForClose, readPins, type OpenItem } from "./session_close_rows.ts";

export const IDLE_MINUTES = 30;

// ---- big-session gate: the close check only runs where the user could have lost the thread ----
export const MIN_REPLIES = 3, MIN_TOKENS = 150_000, MIN_ITEMS = 5;   // > replies, >= tokens (15 % of 1M), > items; ALL three required
export interface SessionStats { replies: number; tokens: number; items: number }
export const isBigSession = (s: SessionStats): boolean => s.replies > MIN_REPLIES && s.tokens >= MIN_TOKENS && s.items > MIN_ITEMS;

/** Assistant replies and peak context tokens from the session log, rows (open or done, any section) from the companion text. */
export function sessionStats(sessionFile: string | undefined, companionRaw: string): SessionStats {
  let replies = 0, tokens = 0;
  try {
    if (sessionFile && existsSync(sessionFile)) for (const l of readFileSync(sessionFile, "utf8").split("\n")) {
      if (!l.includes('"assistant"')) continue;
      try {
        const m = JSON.parse(l)?.message;
        if (m?.role !== "assistant") continue;
        replies++; tokens = Math.max(tokens, Number(m.usage?.totalTokens) || 0);
      } catch { /* partial line */ }
    }
  } catch { /* unreadable log = small */ }
  return { replies, tokens, items: (companionRaw.match(/^- \[[ xXkKpP]\]/gm) ?? []).length };
}

// ---- handover record: handover-extension marks the session key when it wrote a HANDOVER file (the work travels there) ----
// On globalThis so a /reload (fresh module instance in the same process) still knows. A merged session is recognised from its log
// by the checker (isMerged in session_close_check.ts): /merge writes into the merged session's file, not into this process.
const handed = (): Set<string> => ((globalThis as any).__piHandedOver ??= new Set<string>());
export const markHandedOver = (key: string): void => { handed().add(key); };
export const wasHandedOver = (key: string): boolean => handed().has(key);

const defaultChecker = (): string => fileURLToPath(new URL("./session_close_check.ts", import.meta.url));

/** Starts `cmd` in its own session/process group with no stdio: it keeps running after this process exits. */
export function spawnDetached(cmd: string, args: string[]): void {
  const child = nodeSpawn(cmd, args, { detached: true, stdio: "ignore" });
  child.on("error", () => { /* the guard never breaks pi's exit */ });
  child.unref();
}

export interface CloseOpts {
  id: string; cwd: string; companion: string; sessionFile?: string;
  handedOver?: boolean;
  subagent?: boolean;   // default: this process is a pi subagent (PI_SUBAGENT_DEPTH > 0, set by the subagent extension)
  spawn?: (cmd: string, args: string[]) => void;
  checker?: string;
  gate?: boolean;   // true: skip sessions below the big-session minimums (the extension sets it)
}

/** At session shutdown: nothing to do (handed over / nothing open) or a detached checker started. Never throws, never waits. */
export function onSessionClose(o: CloseOpts): "handover" | "none" | "small" | "spawned" {
  try {
    if (o.subagent ?? Number(process.env.PI_SUBAGENT_DEPTH || 0) > 0) return "none";   // subagent runs are not the user's sessions
    if (o.handedOver) return "handover";
    if (o.gate && !isBigSession(sessionStats(o.sessionFile, existsSync(o.companion) ? readFileSync(o.companion, "utf8") : ""))) return "small";
    const rows = existsSync(o.companion) && openForClose(readFileSync(o.companion, "utf8")).length > 0;
    if (!rows && !readPins(o.sessionFile).length) return "none";   // a pinned prompt = unread response: also worth a check
    (o.spawn ?? spawnDetached)(process.execPath, [o.checker ?? defaultChecker(), "--companion", o.companion, "--id", o.id, "--cwd", o.cwd, ...(o.sessionFile ? ["--session-file", o.sessionFile] : [])]);
    return "spawned";
  } catch { return "none"; }
}

/** The notice for paused SesPrio+ items once the user's last input lies IDLE_MINUTES back (once per idle stretch: `raisedFor` = the lastInputAt it was raised for). */
export function idleMessage(o: { lastInputAt: number; now: number; raisedFor?: number; items: OpenItem[]; idleMin?: number }): string | null {
  const idle = o.idleMin ?? IDLE_MINUTES;
  if (o.now - o.lastInputAt < idle * 60_000 || o.raisedFor === o.lastInputAt) return null;
  const paused = o.items.filter(i => i.section === "SesPrio+" && i.mark === "p" && !i.handoverIntended);
  if (!paused.length) return null;
  return `No input for ${idle} min, still paused: ${paused.map(i => i.text.split("\n")[0].replace(/\s+/g, " ").slice(0, 100)).join(" · ")}`;
}
