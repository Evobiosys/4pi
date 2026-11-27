// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// /post <text>: hold <text> until the 5h Claude session window has reset (+1 min), then send it.
//   /post /done wrap up the report     → at reset the command runs as if typed (extension commands dispatch)
//   /post continue with the plan       → at reset a normal user message goes out
// The reset time comes from a fresh usage-cache read; with no running 5h window the text goes out at once.
// A widget above the input shows the queue; click it to cancel. A 1 s wall-clock interval fires right on wake after sleep.
// Zero model tokens until it fires; nothing is injected into the system prompt.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resetAtFromUsage, splitPostCommand, usageFresh, type Usage } from "./post_reset.ts";
import { clockLabel, inLabel } from "./quota_resume.ts";

const WIDGET = "post-reset";
const UL = (s: string) => `\x1b[4m${s}\x1b[24m`;
const CACHE = process.env.PI_USAGE_FILE ?? `${homedir()}/.pi/usage/anthropic_usage.json`;
const REFRESH = process.env.PI_USAGE_SCRIPT ?? `${homedir()}/.pi/scripts/anthropic_usage.py`;

interface Deps { now(): number; every(fn: () => void, ms: number): () => void }
const realDeps: Deps = { now: Date.now, every: (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); } };

export interface Host {
  send(text: string, opts: { deliverAs: "followUp"; expandPromptTemplates: boolean }): void;
  setWidget(c: any): void;
  notify(msg: string): void;
}

export function createQueue(host: Host, deps: Deps = realDeps) {
  let items: string[] = [], fireAt = 0, stop: (() => void) | undefined, tui: any;
  let undo: { items: string[]; fireAt: number } | undefined;
  const lines = (): string[] => items.length
    ? [`⏰ ${items.length} queued for after the reset - at ${clockLabel(fireAt)} (in ${inLabel(fireAt, deps.now())}) what's in the input box will be included — ${UL("click to cancel")}`]
    : undo ? [`↩ Post-reset queue cancelled — ${UL("click to reactivate /post")}`] : [];
  const component = (t: any) => {
    tui = t;
    return { render: () => lines(), invalidate() {}, handleMouse(ev: any) {
      if (ev.type !== "press" || ev.button !== "left") return undefined;
      if (items.length) userCancel(); else reactivate();
      return { handled: true };
    } };
  };
  const refresh = () => { host.setWidget(items.length || undo ? component : undefined); tui?.requestRender?.(); };
  function tick() {
    if (!items.length) return;
    if (deps.now() < fireAt) { tui?.requestRender?.(); return; }
    const out = items; cancel();
    host.notify(`Post-reset: sending ${out.length} queued message${out.length > 1 ? "s" : ""}`);
    for (const t of out) host.send(t, { deliverAs: "followUp", expandPromptTemplates: true });
  }
  function userCancel() {
    const saved = { items, fireAt };
    cancel(); undo = saved; refresh(); host.notify("Post-reset queue cancelled");
  }
  function reactivate() {
    if (!undo) return;
    const u = undo; undo = undefined;
    for (const t of u.items) add(t, u.fireAt);
    host.notify("Post-reset queue reactivated");
  }
  function cancel() { items = []; fireAt = 0; stop?.(); stop = undefined; refresh(); }
  function add(text: string, at: number) {
    undo = undefined;
    items.push(text); fireAt = Math.max(fireAt, at);
    stop ??= deps.every(tick, 1000);
    refresh();
  }
  return { add, cancel, userCancel, reactivate, tick, lines, get size() { return items.length; }, get fireAt() { return fireAt; } };
}

function readUsage(): Usage | undefined {
  try { return JSON.parse(readFileSync(CACHE, "utf8")); } catch { return undefined; }
}
const refreshUsage = () => new Promise<void>((res) => execFile("python3", [REFRESH, "--max-age", "30"], { timeout: 15_000 }, () => res()));

export default function (pi: ExtensionAPI) {
  let q: ReturnType<typeof createQueue> | undefined;
  const handler = async (args: string, ctx: any) => {
    const text = args.trim();
    if (!text) { ctx.ui.notify("Usage: /post <text or /command> — sent 1 min after the 5h session reset (plans without a 5h window: after the weekly reset)", "warning"); return; }
    await refreshUsage();
    const usage = readUsage();
    if (!usageFresh(usage, Date.now())) {
      ctx.ui.notify("Post-reset: could not read the usage window (cache stale) — nothing queued. Retry, or send it yourself later.", "error");
      return;
    }
    const at = resetAtFromUsage(usage, Date.now());
    if (!at) {
      ctx.ui.notify("Post-reset: no 5h window running — sending now", "info");
      pi.sendUserMessage(text, { deliverAs: "followUp", expandPromptTemplates: true });
      return;
    }
    q ??= createQueue({
      send: (t, o) => pi.sendUserMessage(t, o),
      setWidget: (c) => ctx.ui.setWidget(WIDGET, c, { position: "above" }),
      notify: (m) => ctx.ui.notify(m, "info"),
    });
    q.add(text, at);
    ctx.ui.notify(`Queued for ${clockLabel(at)} (in ${inLabel(at, Date.now())}): ${text.length > 60 ? text.slice(0, 57) + "…" : text}`, "info");
  };
  pi.registerCommand("post", { description: "Hold the text/command until 1 min after the 5h session reset (plans without a 5h window: the weekly reset), then send it (no usage window running: sends at once)", handler });
  pi.registerCommand("pending", { description: "Alias of /post", handler });
  // pi dispatches a command only when a space follows it; "/post" + newline would go to the model as text. Catch that form here, and /post at the start of a later line.
  pi.on("input", async (e: any, ctx: any) => {
    const split = e.source === "interactive" ? splitPostCommand(e.text) : undefined;
    if (!split) return { action: "continue" as const };
    if (split.preface) ctx.ui.notify(`/post found below your remark; holding only what follows it. Not sent: "${split.preface.length > 80 ? split.preface.slice(0, 77) + "…" : split.preface}"`, "info");
    await handler(split.text, ctx);
    return { action: "handled" as const };
  });
  pi.on("session_shutdown", async () => { q?.cancel(); q = undefined; });
}
