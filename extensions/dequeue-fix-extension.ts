// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Option+Up edits the queued messages instead of aborting the run and adding a history entry (see dequeue_fix.ts).
// A lone ESC is held HOLD_MS while a run has queued messages: an Up right behind it = Option+Up, re-fed to pi as the native alt+up (dequeue,
// no abort); otherwise the ESC is released to pi unchanged. Zero system-prompt tokens: key hook only.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { HOLD_MS, decideDequeue } from "./dequeue_fix.ts";

const ESC = "\x1b";
const ALT_UP = "\x1b[1;3A";

export default function (pi: ExtensionAPI) {
  let tui: TUI | undefined;
  let ctxLive: any;
  let running = false;
  let questionOpen = false;
  let holding = false;
  let bypass = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsub: (() => void) | undefined;

  pi.events.on("question:state", (d: any) => { questionOpen = !!d?.open; });
  pi.on("agent_start", async () => { running = true; });
  pi.on("agent_settled", async () => { running = false; });

  const feed = (d: string, skipHook = false) => {
    bypass = skipHook;
    try { (tui as any)?.handleTerminalInput(d); } finally { bypass = false; }
  };
  const release = () => { if (timer) clearTimeout(timer); timer = undefined; holding = false; };

  pi.on("session_start", async (_e, ctx) => {
    ctxLive = ctx;
    release();
    unsub?.();
    try {
      ctx.ui.setWidget("dequeue-fix", (t: TUI) => { tui = t; return { invalidate() {}, render: () => [] }; }, { placement: "aboveEditor" });
      unsub = ctx.ui.onTerminalInput?.((d: string) => {
        if (bypass || !tui) return undefined;
        const v = decideDequeue(holding, {
          d, running: running && !ctxLive.isIdle(), queued: ctxLive.hasPendingMessages(), overlay: questionOpen || (tui.hasOverlay?.() ?? false),
        });
        if (v === "hold") {
          holding = true;
          timer = setTimeout(() => { release(); feed(ESC, true); }, HOLD_MS);
          return { consume: true };
        }
        if (v === "dequeue") { release(); feed(ALT_UP); return { consume: true }; }
        if (v === "release_then_pass") { release(); feed(ESC, true); }
        return undefined;
      });
    } catch { /* no UI */ }
  });
  pi.on("session_shutdown", async () => { release(); unsub?.(); unsub = undefined; });
}
