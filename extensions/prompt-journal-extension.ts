// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
/**
 * Prompt journal: no submitted prompt is ever lost (Jakob 2026-12-10, a "/fab <prompt>" and a TrustWeb-report prompt
 * vanished without a trace).
 *
 * - Enter / Option+Enter: the input box is written to ~/.pi/state/prompt_journal/<sid>.jsonl BEFORE the editor, a
 *   slash command or pi's steer/follow-up queue (process memory only) can consume it. The `input` event is a second
 *   capture path (deduped).
 * - A prompt counts as delivered once a user message containing it reaches the session (message_end, role user),
 *   or when it is still in the input box (e.g. "/op <text>" puts the text back).
 * - When the session settles with an own prompt undelivered, a warning names it; at startup, prompts from ended
 *   sessions in this folder that never reached a model are announced. `/lost` puts one back into the input box.
 *
 * Token cost: zero. pi.on() lifecycle handlers, onTerminalInput and registerCommand never reach the model context;
 * no tool, no system-prompt text. Spec: DEVLOG/prompt_journal/spec.txt; tests: prompt_journal_test.ts.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createJournal, isSubmitKey, promptBody, type SubmitRec } from "./prompt_journal.ts";

const DIR = join(homedir(), ".pi", "state", "prompt_journal");
const MODEL_CMDS = new Set(["son", "op", "fab", "hai", "v", "h", "s", "o", "f"]);
const DAY = 24 * 3600_000;

const alive = (pid: number): boolean => {
  if (!pid || pid === process.pid) return pid === process.pid;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
const textOf = (m: any): string => typeof m?.content === "string" ? m.content
  : Array.isArray(m?.content) ? m.content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text ?? "")).join("\n") : "";
const clip = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const hhmm = (ts: number) => new Date(ts).toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" });

export default function (pi: ExtensionAPI) {
  let ui: any;
  let sm: { getSessionId(): string | undefined } | undefined;
  let keyHooked = false;
  let idle: () => boolean = () => false;
  const warned = new Set<string>();
  const journal = createJournal({ dir: DIR, sid: () => { try { return sm?.getSessionId(); } catch { return undefined; } }, pid: process.pid, cwd: process.cwd(), now: () => Date.now(), models: MODEL_CMDS });
  const box = (): string => { try { return String(ui?.getEditorText?.() ?? ""); } catch { return ""; } };

  /** Own prompts that left the box but never reached the model: warn once each. */
  const checkOwn = (): void => {
    if (!ui) return;
    const lost = journal.lost({ sinceMs: DAY, alive, own: true, minAgeMs: 2000, box: box() }).filter((r) => !warned.has(r.id));
    if (!lost.length) return;
    for (const r of lost) warned.add(r.id);
    try { ui.notify(`⚠️ ${lost.length} prompt(s) did not reach the model: "${clip(lost[0].body, 50)}" · /lost puts it back`, "warning"); } catch { /* stale ui */ }
  };

  const onSubmitted = (text: string): void => {
    const id = journal.submit(text);
    if (!id) return;
    const body = promptBody(text, MODEL_CMDS);
    setTimeout(() => {   // Enter that did not submit (autocomplete, overlay) or a command that put the text back: still in the box = safe
      if (box().replace(/\s+/g, " ").toLowerCase().includes(body.toLowerCase())) journal.kept({ k: "submit", id, ts: 0, sid: "", pid: 0, cwd: "", text, body });
    }, 300);
    setTimeout(() => { try { if (idle()) checkOwn(); } catch { /* ignore */ } }, 4000);   // idle 4 s later and not delivered: a handler dropped it
  };

  pi.on("session_start", (event: any, ctx: any) => {
    if (ctx.mode !== "tui") return;
    ui = ctx.ui;
    sm = ctx.sessionManager;
    idle = () => { try { return ctx.isIdle(); } catch { return false; } };
    if (!keyHooked) {
      keyHooked = true;
      ctx.ui.onTerminalInput((data: string) => {
        try { if (isSubmitKey(data)) { const t = box(); if (t.trim()) onSubmitted(t); } } catch { /* never block typing */ }
        return undefined;
      });
    }
    if (event.reason !== "startup" && event.reason !== "resume") return;
    const old = journal.lost({ sinceMs: DAY, alive, box: box() });
    if (old.length) ctx.ui.notify(`⚠️ ${old.length} prompt(s) from ended sessions here never reached a model (newest ${hhmm(old[old.length - 1].ts)}: "${clip(old[old.length - 1].body, 50)}") · /lost`, "warning");
  });

  pi.on("input", (event: any) => {
    if (event.source === "interactive") onSubmitted(String(event.text ?? ""));
    return { action: "continue" };
  });

  pi.on("message_end", (event: any) => {
    if (event?.message?.role === "user") journal.user(textOf(event.message));
  });

  pi.on("agent_settled", () => { checkOwn(); });

  pi.registerCommand("lost", {
    description: "Prompts that never reached the model (this session and ended sessions here, 48 h): put one back into the input box",
    handler: async (_args: string, ctx: any) => {
      const all: SubmitRec[] = [
        ...journal.lost({ sinceMs: 2 * DAY, alive, own: true, box: box() }),
        ...journal.lost({ sinceMs: 2 * DAY, alive, box: box() }),
      ].sort((a, b) => b.ts - a.ts);
      if (!all.length) { ctx.ui.notify("No lost prompts: everything submitted in the last 48 h reached a model or is in the input box", "info"); return; }
      const labels = all.map((r) => `${hhmm(r.ts)} ${r.sid}: ${clip(r.text.replace(/\s+/g, " "))}`);
      const DISMISS = `Dismiss all ${all.length} (they stay in the journal)`;
      const pick = await ctx.ui.select(`Lost prompts (${all.length}) · pick one to put it back into the input box`, [...labels, DISMISS]);
      if (!pick) return;
      if (pick === DISMISS) { for (const r of all) journal.dismiss(r); ctx.ui.notify(`Dismissed ${all.length}`, "info"); return; }
      const r = all[labels.indexOf(pick)];
      if (!r) return;
      const cur = box().trim();
      ctx.ui.setEditorText(cur ? `${cur}\n\n${r.text}` : r.text);
      journal.kept(r);
      warned.add(r.id);
    },
  });
}
