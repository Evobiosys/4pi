// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /undo — rewind the conversation to before your earlier prompts (Claude Code style).
 *
 * Drops user prompts (and everything the agent did after them) from the active branch;
 * the old branch stays reachable via /tree. File edits already made are NOT reverted.
 *
 * Usage: /undo                  undo 1 prompt, restore its text into the input box
 *        /undo 4                undo 4 prompts, restore the oldest undone one into the box
 *        /undo /undo /undo      same as /undo 3 (each /undo counts one)
 *        /undo <text>           undo 1 prompt and send <text> as the new prompt at once
 *        /undo 3 <text>         undo 3 prompts, then send <text> as the new prompt
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function promptText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => b?.type === "text")
    .map((b) => b.text)
    .join("\n");
}

/** Parse "[N | /undo ...] [text]" into a count and the new prompt text. */
export function parse_undo_args(args: string): { count: number; text: string } {
  let rest = args.trim();
  let count = 0;
  let rep_count = 0;
  for (;;) {
    const rep = rest.match(/^\/undo\b\s*/i);
    if (rep) {
      rep_count += 1;
      rest = rest.slice(rep[0].length);
      continue;
    }
    const num = rest.match(/^(\d+)\b\s*/);
    if (num && rep_count === 0) {
      count = parseInt(num[1], 10);
      rest = rest.slice(num[0].length);
    }
    break;
  }
  // The command word itself counts once; each repeated "/undo" in args adds one.
  const total = rep_count > 0 ? rep_count + 1 : count;
  return { count: Math.max(total, 1), text: rest.trim() };
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("undo", {
    description: "Rewind prompts: /undo, /undo 3, /undo /undo, /undo <new text>, /undo 3 <new text>",
    handler: async (args, ctx) => {
      await ctx.waitForIdle();
      const { count, text: newText } = parse_undo_args(args);
      const users = ctx.sessionManager
        .getBranch()
        .filter((e: any) => e.type === "message" && e.message?.role === "user");
      if (users.length === 0) {
        ctx.ui.notify("Nothing to undo: no user prompt in this branch.", "warning");
        return;
      }
      const n = Math.min(count, users.length);
      const target: any = users[users.length - n];
      const oldText = promptText(target.message.content);
      const restore = newText ? "" : oldText;
      const note = `Undid ${n} prompt${n > 1 ? "s" : ""}${n < count ? ` (only ${n} existed)` : ""}. File edits were not reverted.`;

      if (target.parentId) {
        await ctx.navigateTree(target.parentId, { summarize: false });
        if (newText) await pi.sendUserMessage(newText);
        else ctx.ui.setEditorText(restore);
        ctx.ui.notify(note, "info");
      } else {
        // First prompt of the session: no parent to navigate to, so fork before it.
        await ctx.fork(target.id, {
          withSession: async (c: any) => {
            if (newText) await c.sendUserMessage(newText);
            else c.ui.setEditorText(restore);
            c.ui.notify(note, "info");
          },
        });
      }
    },
  });
}
