// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Session-close guard — a session stays open until its work is done, merged or handed over.
 *
 * Closing (session_shutdown, reason "quit"): when the session's companion file (roadmaps/companion_<id>.md) still has open rows
 * (SesPrio+ `- [ ]`/`- [p]`, roadmap `- [ ]`, stash drafts; minus `#handover-intended`), a DETACHED process
 * (session_close_check.ts, own process group, survives pi) asks the local model host → Haiku 5.5 → Sonnet 5.5 whether each is done, marks the done
 * ones `- [k]` and shows ONE popup for what is still open/unsure. Skipped: a session that wrote a handover (handover-extension marks it),
 * and a merged one (the checker finds /merge's compaction entry in its log). Row tags: `#handover-intended`, `#check:local|haiku|sonnet`.
 *
 * Gate: only big sessions are checked: > 3 replies AND >= 150k tokens AND > 5 companion rows (session_close_guard.ts isBigSession).
 *
 * Open: a `- [p]` SesPrio+ item comes back as a notice 30 min after the user's last input (once per idle stretch). Folds in the
 * logic of an earlier remind-idle shell script (its session-exit popup is now the checker's popup).
 *
 * System-prompt cost: zero (registers no tools, commands or prompt text; log ~/.local/share/session-close-guard/<id>.log).
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { companionPath } from "./roadmap_blocks.ts";
import { collectItems } from "./session_close_rows.ts";
import { idleMessage, onSessionClose, wasHandedOver } from "./session_close_guard.ts";

const sessionKey = (id: string): string => /^pi\d{6}/.test(id) ? id : (id || "session").split("-")[0].slice(0, 8);   // same key as theonething/stash/handover

export interface InstallOpts { spawn?: (cmd: string, args: string[]) => void; now?: () => number; tickMs?: number }

export function install(pi: ExtensionAPI, o: InstallOpts = {}): { tick: () => void } {
  const now = o.now ?? Date.now;
  let snap: { id: string; key: string; cwd: string; sessionFile?: string; notify: (m: string) => void } | undefined;
  let lastInputAt = now(), raisedFor: number | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const capture = (ctx: any): void => {
    try {
      const id = String(ctx.sessionManager?.getSessionId?.() ?? "") || process.env.PI_SESSION_ID || "";
      const cwd = String(ctx.cwd);
      const sessionFile = ctx.sessionManager?.getSessionFile?.() || undefined;
      snap = { id, key: sessionKey(id), cwd, sessionFile, notify: (m) => { try { ctx.ui.notify(m, "warning"); } catch { /* stale ctx */ } } };
    } catch { /* stale ctx: keep the last good snapshot */ }
  };
  const file = (): string => companionPath(join(snap!.cwd, "roadmaps"), snap!.key);

  const tick = (): void => {
    try {
      if (!snap) return;
      const f = file();
      if (!existsSync(f)) return;
      const msg = idleMessage({ lastInputAt, now: now(), raisedFor, items: collectItems(readFileSync(f, "utf8")) });
      if (!msg) return;
      raisedFor = lastInputAt;
      snap.notify(msg);
    } catch { /* never disturb the session */ }
  };

  pi.on("session_start", async (_e, ctx) => {
    capture(ctx);
    lastInputAt = now(); raisedFor = undefined;
    if (timer) clearInterval(timer);
    const ms = o.tickMs ?? 60_000;
    if (ms > 0) { timer = setInterval(tick, ms); timer.unref?.(); }
  });

  pi.on("input", async (e: any, ctx) => {
    if (e?.source === "interactive") { lastInputAt = now(); capture(ctx); }
    return { action: "continue" } as const;
  });

  pi.on("session_shutdown", async (e: any, ctx) => {
    if (timer) { clearInterval(timer); timer = undefined; }
    if (e?.reason !== "quit") return;   // reload / new / resume / fork replace the session instead of closing it
    try {
      if (!snap) capture(ctx);
      if (!snap) return;
      onSessionClose({ id: snap.id, cwd: snap.cwd, companion: file(), sessionFile: snap.sessionFile, handedOver: wasHandedOver(snap.key), spawn: o.spawn, gate: true });
    } catch { /* never block pi's exit */ }
  });

  return { tick };
}

export default function (pi: ExtensionAPI): void { install(pi); }
