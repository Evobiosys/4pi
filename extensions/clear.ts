// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /clear — alias for the built-in /new command.
 *
 * Starts a fresh session via ctx.newSession(). Stash and roadmap are files,
 * so they reload with the new session; only the conversation resets.
 *
 * Usage: /clear
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("clear", {
    description: "Alias for /new: start a new session",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      await ctx.newSession();
    },
  });
}
