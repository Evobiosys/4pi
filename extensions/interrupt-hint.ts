// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Plain Esc no longer interrupts (app.interrupt = ctrl+alt+[, i.e. Opt+Esc in keybindings.json).
 * While the agent works, a plain Esc shows a hint instead of silently doing nothing — but only in the bare session:
 * silent while any overlay (roadmap / 1Prio / stash picker / fork picker: "overlay:state") or the question box is open.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let asking = false;   // question box open: Esc belongs to the box (cancel/edit), no hint
  const overlays = new Set<string>();   // open overlays: Esc belongs to them
  pi.events.on("question:state", (d: any) => { asking = !!d?.open; });
  pi.events.on("overlay:state", (d: any) => { const name = String(d?.name ?? ""); if (d?.open) overlays.add(name); else overlays.delete(name); });
  pi.on("session_start", (_event, ctx) => {
    asking = false; overlays.clear();   // a session switch can drop a pending custom() promise whose close event never fires
    ctx.ui.onTerminalInput((data) => {
      if (data === "\x1b" && !asking && !overlays.size && !ctx.isIdle()) ctx.ui.notify("Esc does not interrupt. Press Opt+Esc to abort.", "warning");
      return undefined;
    });
  });
}
