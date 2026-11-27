// SPDX-License-Identifier: MIT AND LicenseRef-AMPL-1.0
// Derived from pi (github.com/earendil-works/pi) examples/extensions/notify.ts, MIT, (c) Earendil Inc. Modifications (c) Jakob Possert-Bienzle.
// AFK notifier: native terminal notification on agent_settled. No setting, no /afk command.
// Notification escape sequences as in pi examples/extensions/notify.ts (MIT)
// (OSC 777 for iTerm2/Ghostty/WezTerm, OSC 99 for Kitty) + terminal bell.
// Zero model tokens: event handlers only.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { execFile } from "node:child_process";

// Escape sequences as in pi examples/extensions/notify.ts (MIT).
function notify(title: string, body: string): void {
  if (process.env.KITTY_WINDOW_ID) {
    process.stdout.write(`\x1b]99;i=1:d=0;${title}\x1b\\`);
    process.stdout.write(`\x1b]99;i=1:p=body;${body}\x1b\\`);
  } else {
    process.stdout.write(`\x1b]777;notify;${title};${body}\x07`);
  }
  process.stdout.write("\x07"); // bell
}

const AFK_GRACE_MS = 30_000;

export default function (pi: ExtensionAPI) {
  // The user typing again ends AFK mode (the permission profile an external script may have switched on).
  pi.on("input", async (e, ctx) => {
    const dir = join(homedir(), ".claude");
    const marker = join(dir, "afk-profile.active");
    if (e.source !== "interactive" || !existsSync(marker) || existsSync(join(dir, "afk-keep.active"))) return { action: "continue" };
    // Grace period: typing right after AFK went on (manual switch-on) must not end it at once.
    if (Date.now() - statSync(marker).mtimeMs < AFK_GRACE_MS) return { action: "continue" };
    execFile("python3", ["-I", join(homedir(), ".pi", "scripts", "afk_toggle.py"), "off"], (err) => {
      try { ctx.ui.notify(err ? "AFK mode could not be switched off" : "AFK mode off (you are typing again)", err ? "warning" : "info"); } catch { /* ui gone */ }
    });
    return { action: "continue" };
  });

  pi.on("agent_settled", async () => {
    notify("Pi", "Ready for input");
  });
}
