// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// auto-continue: when the model's reply was cut off at the output limit (stopReason "length"), send "continue"
// so the answer finishes without the user typing it (auto-send
// "continue" on truncation). At most MAX_AUTO_CONTINUES in a row; a normal end
// (stop / toolUse / error / aborted) resets the chain. The limit stops a model that never finishes.
//
// Token cost: ZERO system-prompt tokens (an agent_end handler only; nothing is injected). Each automatic
// "continue" is one short user message in the transcript, the same as typing it.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MAX_AUTO_CONTINUES = 3;

/** True when the LAST assistant message of the run stopped because of the output length limit. */
export function cutOff(messages: readonly unknown[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; stopReason?: string } | undefined;
    if (m?.role === "assistant") return m.stopReason === "length";
  }
  return false;
}

export default function (pi: ExtensionAPI) {
  let chain = 0;   // automatic continues sent since the last normal end
  pi.on("agent_end", async (ev, ctx) => {
    if (!cutOff(ev.messages)) { chain = 0; return; }
    if (chain >= MAX_AUTO_CONTINUES) {
      ctx.ui.notify(`Reply cut off again; stopped after ${MAX_AUTO_CONTINUES} automatic continues. Type "continue" to go on.`, "warning");
      return;
    }
    chain++;
    ctx.ui.notify(`Reply cut off at the output limit → sending "continue" (${chain}/${MAX_AUTO_CONTINUES})`, "info");
    pi.sendUserMessage("continue", { deliverAs: "followUp" });   // queued behind the ending run → starts the next one
  });
}
