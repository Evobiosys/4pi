// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * rm-guard (pi adapter): every bash tool call in a pi session or pi subagent goes through a Python core (rm_guard_core.py):
 *   rewrite  rm outside scratch space -> trash (Finder Trash, restorable)   [event.input.command is mutated in place]
 *   block    glob/bare rm, find -delete, rsync --delete, git clean -f, git checkout .   [the model gets the reason]
 * Core lookup: env PI_RM_GUARD_CORE -> bundled ./guards/rm_guard_core.py -> ~/.claude/guards/rm_guard_core.py.
 * No core, no python3 or no `trash` command: ONE warning at session_start ("rm-guard inactive: ..."), never silent.
 * System-prompt cost: zero tokens.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TAG = "rm-guard: ";
const BUNDLED = fileURLToPath(new URL("./guards/rm_guard_core.py", import.meta.url));

export function findCore(env: NodeJS.ProcessEnv = process.env, bundled: string = BUNDLED, home: string = homedir(), exists: (p: string) => boolean = existsSync): string | undefined {
  return [env.PI_RM_GUARD_CORE, bundled, `${home}/.claude/guards/rm_guard_core.py`].find((p): p is string => !!p && exists(p));
}

/** Why the guard cannot work (null = ready). `has` probes a command on PATH. */
export function inactiveReason(core: string | undefined, has: (cmd: string) => boolean = (c) => spawnSync("sh", ["-c", `command -v ${c}`]).status === 0): string | null {
  if (!core) return "no rm_guard_core.py found (set PI_RM_GUARD_CORE); deletions are NOT rewritten or blocked";
  if (!has("python3")) return "python3 not found; deletions are NOT rewritten or blocked";
  if (!has("trash")) return "`trash` command not found: rewritten rm commands would fail (macOS 14+ ships /usr/bin/trash)";
  return null;
}

const CORE = findCore();

export function check(cmd: string, core: string | undefined = CORE): { action: "allow" | "rewrite" | "block"; command: string; reason: string } {
  if (!core) return { action: "allow", command: cmd, reason: "" };
  const r = spawnSync("python3", ["-I", core, "--check", cmd], { encoding: "utf8", timeout: 10_000 });
  try { return JSON.parse(r.stdout); } catch { return { action: "allow", command: cmd, reason: "" }; }
}

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", async (_e, ctx) => {
    const why = inactiveReason(CORE);
    if (why) ctx.ui.notify(`rm-guard inactive: ${why}`, "warning");
  });
  pi.on("tool_call", async (event) => {
    if ((event as { toolName?: string }).toolName !== "bash") return;
    const input = (event as { input?: { command?: string } }).input ?? {};
    const r = check(String(input.command ?? ""));
    if (r.action === "block") {
      return { block: true, reason: `${TAG}blocked. ${r.reason}. Deletions go to the Trash (\`trash <path>\`) or a dated archive; never route around this guard.` };
    }
    if (r.action === "rewrite") {
      input.command = `${r.command} && echo '[rm-guard] rewrote rm -> trash (Finder Trash, restorable): ${r.reason.replace(/'/g, "")}'`;
    }
  });
}
