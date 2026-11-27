// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /also <note> — a side channel to the orchestrator that never disturbs it.
 *   typed while a run is going (or idle): the note is stored in a ledger (~/.pi/run/also/<sid>.json, never lost across reload/crash),
 *   a helper subagent (claude -p, Sonnet 5.5, no tools) reads it, may ask the user clarifying questions in a dialog (the dialog and the
 *   answers never enter the main context), and returns a terse brief. The brief joins the main run like steering (additive custom message,
 *   delivered after the current tool calls, before the next model call). Before the run may settle (agent_before_settle) the extension
 *   waits for open helpers, injects every ready brief and demands an "also #N: done" confirmation line (max 2 nudges per note).
 * Steering guard: a plain mid-run steer is wrapped as ADDITIVE ("keep going with your current task and also handle this"); only an explicit
 *   prefix (now: / stop: / interrupt: / abort: / !!) lets it replace the current work.
 * System-prompt cost: zero (commands, hooks and custom messages only; text reaches the model only when a note or steer is sent).
 */
import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
  addItem, ackFrom, defaultDir, deliveryText, finalPrompt, load, nudgeText, parseTriage, protectSteer, readyItems,
  setStatus, triagePrompt, unconfirmed, widgetLines, type AlsoItem, type Triage,
} from "./also_queue.ts";

const MODEL = "claude-sonnet-5-5";
const HELPER_TIMEOUT_MS = 90_000;
const MAX_NUDGES = 2;
const WIDGET = "also";

const askHelper = (prompt: string): Promise<string> =>
  new Promise((res) => {
    const child = execFile(
      "claude", ["-p", "--model", MODEL, "--tools", "", "--no-session-persistence", "--disable-slash-commands", "--setting-sources", "", "--output-format", "text"],
      { encoding: "utf8", timeout: HELPER_TIMEOUT_MS, maxBuffer: 1 << 20 },
      (err, stdout) => res(err ? "" : String(stdout ?? "")),
    );
    child.stdin?.end(prompt);
  });

export default function (pi: ExtensionAPI) {
  const dir = defaultDir();
  let sid = "";
  let ctxLive: any;
  let streaming = false;
  let settling = false;
  let mainTask = "";                 // last real user prompt, context for the helper only
  let runText = "";                  // assistant text of the current run (confirmation lines are searched here)
  const inflight = new Map<number, Promise<void>>();
  let dialogChain: Promise<unknown> = Promise.resolve();   // one dialog at a time

  const items = (): AlsoItem[] => (sid ? load(dir, sid) : []);
  const refresh = () => {
    try { const l = widgetLines(items()); ctxLive?.ui.setWidget(WIDGET, l.length ? l : undefined); } catch { /* stale ctx */ }
  };
  const status = (id: number, st: AlsoItem["status"], extra: Parameters<typeof setStatus>[4] = {}) => { setStatus(dir, sid, id, st, extra); refresh(); };

  const ask = (id: number, q: string): Promise<string> => {
    const p = dialogChain.then(() => ctxLive?.ui.input(`also #${id} · helper asks: ${q}`, "answer, or Esc to skip")).then((a: string | undefined) => a ?? "");
    dialogChain = p.catch(() => undefined);
    return p.catch(() => "");
  };

  const send = (it: AlsoItem) => {
    status(it.id, "delivered");
    pi.sendMessage(
      { customType: "also-note", content: deliveryText(load(dir, sid).find((i) => i.id === it.id) ?? it), display: true, details: { id: it.id } },
      { deliverAs: "steer", triggerTurn: true },
    );
  };

  // ready briefs go to the main run at once, unless the run is settling (before_settle collects them itself)
  const flushReady = () => { if (settling) return; for (const it of readyItems(items())) send(it); };

  async function work(it: AlsoItem): Promise<void> {
    try {
      let t: Triage = parseTriage(await askHelper(triagePrompt(it.text, mainTask)), it.text);
      if (t.questions.length) {
        status(it.id, "asking");
        const qa: { q: string; a: string }[] = [];
        for (const q of t.questions) qa.push({ q, a: await ask(it.id, q) });
        t = parseTriage(await askHelper(finalPrompt(it.text, mainTask, qa)), it.text);
      }
      status(it.id, "ready", { brief: t.brief || it.text, raw: !!t.failed });
    } catch {
      status(it.id, "ready", { brief: it.text, raw: true });   // never lost: the raw note goes through
    }
    flushReady();
  }

  const start = (it: AlsoItem) => {
    if (inflight.has(it.id)) return;
    const p = work(it).finally(() => inflight.delete(it.id));
    inflight.set(it.id, p);
  };

  pi.registerMessageRenderer("also-note", (message: any, { outputPad }: any, theme: any) => {
    const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
    const body = String(message.content ?? "").split("\n").slice(0, 3).join("\n");
    box.addChild(new Text(theme.fg("accent", "📎 ") + body, 0, 0));
    return box;
  });

  pi.registerCommand("also", {
    description: "Side note for the running orchestrator: a helper reads it, may ask you, then it joins the run additively | /also <note>",
    handler: async (args, ctx) => {
      ctxLive = ctx;
      sid = sid || (ctx.sessionManager.getSessionId?.() ?? "");
      const note = args.trim();
      if (!sid) { ctx.ui.notify("/also: no session id yet", "error"); return; }
      if (!note) {
        const l = widgetLines(items());
        ctx.ui.notify(l.length ? l.join("\n") : "/also <note>: no open notes", "info");
        return;
      }
      const it = addItem(dir, sid, note);
      refresh();
      ctx.ui.notify(`also #${it.id} queued: a helper reads it; the main run is not disturbed`, "info");
      start(it);
    },
  });

  pi.on("session_start", async (_e, ctx) => {
    ctxLive = ctx;
    sid = ctx.sessionManager.getSessionId?.() ?? "";
    if (!sid) return;
    for (const it of items()) if (it.status === "triage" || it.status === "asking") start(it);   // crash/reload: resume, never drop
    refresh();
    flushReady();
  });

  pi.on("agent_start", async (_e, ctx) => { ctxLive = ctx; streaming = true; runText = ""; });
  pi.on("agent_settled", async () => { streaming = false; settling = false; flushReady(); });

  pi.on("message_end", async (e: any) => {
    const m = e?.message;
    if (m?.role !== "assistant") return;
    const c = m.content;
    runText += "\n" + (typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "");
  });

  // Steering guard + task memory.
  pi.on("input", async (event: any) => {
    if (event.source === "extension") return { action: "continue" };
    if (!event.streamingBehavior && !event.text.trimStart().startsWith("/")) mainTask = event.text.slice(0, 600);
    const text = protectSteer(event.text, event.streamingBehavior, streaming && !!mainTask);
    return text === event.text ? { action: "continue" } : { action: "transform", text };
  });

  // The run may not settle while notes are open: wait for helpers, inject ready briefs, demand confirmation lines.
  pi.on("agent_before_settle", async (event: any, ctx: any) => {
    ctxLive = ctx;
    if (!sid) return;
    settling = true;
    try {
      if (inflight.size) await Promise.allSettled([...inflight.values()]);
      const ack = ackFrom(items(), runText);
      for (const id of ack) status(id, "acked");
      const drafts: any[] = [];
      for (const it of readyItems(items())) {
        status(it.id, "delivered");
        drafts.push({ type: "custom_message", customType: "also-note", content: deliveryText(load(dir, sid).find((i) => i.id === it.id) ?? it), display: true, details: { id: it.id } });
      }
      if (!drafts.length) {
        const owed = unconfirmed(items()).filter((i) => i.nudges < MAX_NUDGES);
        for (const i of unconfirmed(items()).filter((x) => x.nudges >= MAX_NUDGES)) {
          status(i.id, "acked");
          ctx.ui.notify(`also #${i.id}: still unconfirmed after ${MAX_NUDGES} reminders — check it yourself: ${i.text.slice(0, 60)}`, "warning");
        }
        if (owed.length) {
          for (const i of owed) setStatus(dir, sid, i.id, "delivered", { nudges: i.nudges + 1 });
          drafts.push({ type: "custom_message", customType: "also-nudge", content: nudgeText(owed), display: true });
        }
      }
      refresh();
      return drafts.length ? { entries: [...event.entries, ...drafts], continue: true } : undefined;
    } finally {
      settling = false;
    }
  });
}
