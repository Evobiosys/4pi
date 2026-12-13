// checkpoint: after every write/edit tool result, the touched file is committed to a shadow git repo (see checkpoint.ts).
// The hook only queues the job (no await, off the turn path); /checkpoint list|restore <n> restores files, chat untouched.
// Zero model tokens: hooks + command only, nothing reaches the system prompt.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute, resolve } from "node:path";
import { snapshot, list, restore, repoFor } from "./checkpoint.ts";

export default function (pi: ExtensionAPI) {
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(job: () => Promise<T>) => { const r = queue.then(job); queue = r.catch(() => {}); return r; };
  const sid = (ctx: any) => { try { return ctx.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || "?"; } catch { return "?"; } };
  pi.on("tool_result", (event: any, ctx: any) => {
    if (event.isError || (event.toolName !== "write" && event.toolName !== "edit")) return;
    const p = event.input?.path ?? event.input?.file_path; if (typeof p !== "string") return;
    const file = isAbsolute(p) ? p : resolve(ctx.cwd, p);
    enqueue(() => snapshot(repoFor(ctx.cwd), file, sid(ctx), String(event.toolCallId))).catch(() => {}); // never break a turn
  });
  pi.registerCommand("checkpoint", {
    description: "/checkpoint list | restore <n>: file checkpoints per write/edit, chat untouched",
    handler: async (args: string, ctx: any) => {
      const [cmd, n] = args.trim().split(/\s+/), repo = repoFor(ctx.cwd);
      try {
        if (cmd === "restore" && /^\d+$/.test(n ?? "")) { const r = await enqueue(() => restore(repo, +n)); ctx.ui.notify(`checkpoint ${n} restored (${r.files} files); undo with the pre-restore entry`, "info"); }
        else if (cmd === "list") { const l = (await enqueue(() => list(repo))).slice(-15); ctx.ui.notify(l.length ? l.map((e) => `${e.n}  ${new Date(e.time * 1000).toTimeString().slice(0, 8)}  ${e.label}`).join("\n") : "no checkpoints yet", "info"); }
        else ctx.ui.notify("usage: /checkpoint list | restore <n>", "info");
      } catch (e: any) { ctx.ui.notify(`checkpoint: ${String(e?.message ?? e).slice(0, 200)}`, "error"); }
    },
  });
}
