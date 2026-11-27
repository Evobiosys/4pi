// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// /verify — run the project's test/verify command before the model declares done.
// Always on. /no-verify (alias /noverify) skips the CURRENT run only.
// /verify runs the command once manually. Command: VERIFY_COMMAND constant below.
// Auto: on agent_before_settle, if a command is set + the just-finished turn
// edited files → run it; on fail, append a "verify-failed" message + continue the turn
// so the model fixes before reporting done. Loop-guarded (max 2 fix attempts per user prompt).
// Zero model tokens for the test run; one extra turn only on fail.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
// Test command run by the gate; inert while empty. Edit, then /reload.
const VERIFY_COMMAND = "";

async function run(cmd: string, cwd: string): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await exec(cmd, { cwd, shell: true, maxBuffer: 1 << 20 });
    return { ok: true, out: (stdout + stderr).trim().slice(0, 2000) };
  } catch (e: any) {
    const out = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n");
    return { ok: false, out: out.trim().slice(0, 2000) };
  }
}

// Did the latest turn (since the last user message) edit files?
function turnEditedFiles(branch: any[]): boolean {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "message" && e.message?.role === "user" && !e.message?.customType) break;
    if (e.type === "message" && e.message?.role === "assistant") {
      const blocks = e.message?.content ?? [];
      if (blocks.some((b: any) => b.type === "toolCall" && ["edit", "write", "bash"].includes(b.name))) {
        return true;
      }
    }
  }
  return false;
}

function userKey(branch: any[]): string {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "message" && e.message?.role === "user" && !e.message?.customType) {
      const txt = (e.message.content ?? [])
        .filter((c: any) => c.type === "text")
        .map((c: any) => c.text)
        .join("")
        .slice(0, 80);
      return txt || "";
    }
  }
  return "";
}

export default function (pi: ExtensionAPI) {
  // Loop guard keyed to the last *user* message (turn_start fires for continuations too).
  let lastUserKey = "";
  let retriesForUser = 0;
  // One-shot skip: /no-verify suppresses verify for the current run only.
  let skipNext = false;

  const skipOnce = {
    description: "Skip verify for the current run only (alias: /noverify)",
    handler: async (_args: string, ctx: { ui: { notify(msg: string, level: "info"): void } }) => {
      skipNext = true;
      ctx.ui.notify("verify skipped for this run", "info");
    },
  };
  pi.registerCommand("no-verify", skipOnce);
  pi.registerCommand("noverify", { ...skipOnce, description: "Alias of /no-verify" });

  pi.registerCommand("verify", {
    description: "Run the verify/test command once (VERIFY_COMMAND in verify-extension.ts)",
    handler: async (_args, ctx) => {
      if (!VERIFY_COMMAND) {
        ctx.ui.notify("set VERIFY_COMMAND in verify-extension.ts first", "warning");
        return;
      }
      const r = await run(VERIFY_COMMAND, ctx.cwd);
      ctx.ui.notify(r.ok ? "✓ verify passed" : "✗ verify FAILED", r.ok ? "info" : "error");
      if (!r.ok) ctx.ui.notify(r.out.slice(0, 800), "error");
    },
  });

  pi.on("agent_before_settle", async (_e, ctx) => {
    if (skipNext) {
      skipNext = false;
      return;
    }
    if (!VERIFY_COMMAND) return; // inert w/o a command
    const branch = ctx.sessionManager.getBranch();
    const key = userKey(branch);
    if (key !== lastUserKey) {
      lastUserKey = key;
      retriesForUser = 0;
    }
    if (retriesForUser >= 2) return; // loop guard
    if (!turnEditedFiles(branch)) return;
    const r = await run(VERIFY_COMMAND, ctx.cwd);
    if (r.ok) return;
    retriesForUser++;
    return {
      continue: true,
      entries: [
        {
          type: "custom_message" as const,
          customType: "verify-failed",
          content: `⚠ Verify failed. Fix before reporting done.\n\nCommand: ${VERIFY_COMMAND}\n\nOutput:\n${r.out}`,
          display: true,
        },
      ],
    };
  });

  pi.registerMessageRenderer(
    "verify-failed",
    (_msg, _opts, theme) => new Text(theme.fg("error", "⚠ verify failed — see message above"), 0, 0),
  );
}
