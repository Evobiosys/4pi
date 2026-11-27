// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /licence-check [path] [--snippets] — REUSE lint (offline) on the repo; with --snippets also a SCANOSS
 * snippet scan, which sends file fingerprints (not source) to the SCANOSS public API.
 * Command only: adds no tokens to the model's system prompt.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseArgs, planCommands, summarizeReuse, summarizeScanoss } from "./licence_check.ts";

const run = promisify(execFile);

export default function (pi: ExtensionAPI) {
  pi.registerCommand("licence-check", {
    description: "REUSE licence lint; --snippets adds SCANOSS snippet scan (sends fingerprints out) (usage: /licence-check [path] [--snippets])",
    handler: async (args, ctx) => {
      const flags = parseArgs(args, ctx.cwd);
      ctx.ui.notify(`licence-check: scanning ${flags.path}…`, "info");
      const lines: string[] = [];
      for (const c of planCommands(flags)) {
        // reuse lint exits 1 when non-compliant; its JSON is still on stdout.
        const out = await run(c.cmd, c.args, { maxBuffer: 64 * 1024 * 1024 }).catch((e) => ({ stdout: e.stdout ?? "", stderr: e.stderr ?? String(e) }));
        try {
          lines.push(c.label === "reuse" ? summarizeReuse(out.stdout) : summarizeScanoss(out.stdout));
        } catch {
          lines.push(`${c.label}: failed: ${(out.stderr || out.stdout).slice(0, 300)}`);
        }
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
