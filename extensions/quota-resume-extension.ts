// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// quota-resume: when a run dies on the Claude session limit ("Claude quota exceeded — rate limit (five_hour) —
// resets 2:00:00 PM"), offer to continue by itself one minute after the reset.
//   - a confirm popup (Enter = yes) arms it; a widget above the input stays visible: click it to arm / cancel
//   - armed: the widget says so with the clock time; at reset + 1 min the CURRENT input-box text is sent
//     (box cleared), or plain "continue" when the box is empty — the user can keep editing the prompt until then
//   - a 1 s interval compares the wall clock, so a Mac that slept through the reset fires right on wake
// Zero model tokens until it fires (one ordinary user message then); nothing is injected into the system prompt.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseResetClock, fireAtFor, payload, clockLabel, inLabel } from "./quota_resume.ts";

const WIDGET = "quota-resume";
const UL = (s: string) => `\x1b[4m${s}\x1b[24m`;

interface Deps { now(): number; every(fn: () => void, ms: number): () => void }
const realDeps: Deps = { now: Date.now, every: (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); } };

/** Minimal slice of ctx.ui + pi the controller needs (keeps it testable without a TUI). */
export interface Host {
  getEditorText(): string;
  setEditorText(t: string): void;
  send(text: string): void;
  setWidget(lines: any): void;
  confirm(title: string, msg: string): Promise<boolean>;
  notify(msg: string): void;
}

export function createController(host: Host, deps: Deps = realDeps) {
  let fireAt = 0, armed = false, stop: (() => void) | undefined, tui: any;

  const lines = (): string[] => {
    if (!fireAt) return [];
    const at = clockLabel(fireAt);
    return armed
      ? [`⏰ Auto-continue armed for ${at} (in ${inLabel(fireAt, deps.now())}) — sends the input box text, or "continue" if empty. ${UL("click to cancel")}`]
      : [`⏰ Session limit — ${UL(`click or press Enter in the popup to auto-continue at ${at}`)}`];
  };
  const refresh = () => { host.setWidget(fireAt ? component : undefined); tui?.requestRender?.(); };
  const component = (t: any) => {
    tui = t;
    return {
      render: () => lines(),
      invalidate() {},
      handleMouse(ev: any) {
        if (ev.type !== "press" || ev.button !== "left") return undefined;
        armed ? disarm() : arm();
        return { handled: true };
      },
    };
  };

  function tick() {
    if (!armed) return;
    if (deps.now() < fireAt) { tui?.requestRender?.(); return; }
    const text = payload(host.getEditorText());
    host.setEditorText("");
    clear();
    host.notify(`Auto-continue: sending ${text === "continue" ? '"continue"' : "your input box text"}`);
    host.send(text);
  }
  function arm() {
    armed = true;
    stop ??= deps.every(tick, 1000);
    refresh();
  }
  function disarm() { armed = false; stop?.(); stop = undefined; refresh(); }
  function clear() { armed = false; stop?.(); stop = undefined; fireAt = 0; refresh(); }

  return {
    get armed() { return armed; }, get fireAt() { return fireAt; }, lines, component, arm, disarm, clear, tick,
    /** A run just died on the session limit: remember the target time, show the widget, ask once. */
    offer(msg: string, now = new Date(deps.now())) {
      const clock = parseResetClock(msg);
      if (!clock) return false;
      fireAt = fireAtFor(now, clock);
      armed = false;
      refresh();
      void host.confirm("Session limit reached", `Auto-continue at ${clockLabel(fireAt)} (reset + 1 min)?\nThe input box text at that moment is sent (or "continue" if empty); you can keep editing it.`)
        .then((yes) => { if (yes && fireAt && !armed) arm(); }).catch(() => {});
      return true;
    },
  };
}

/** Error text of the run's last assistant message, if it stopped on an error. */
export function lastError(messages: readonly unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
    if (m?.role === "assistant") return m.stopReason === "error" ? m.errorMessage : undefined;
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  let ctrl: ReturnType<typeof createController> | undefined;
  const start = (ctx: any, err: string) => {
    ctrl?.clear();
    ctrl = createController({
      getEditorText: () => ctx.ui.getEditorText(),
      setEditorText: (t) => ctx.ui.setEditorText(t),
      send: (t) => pi.sendUserMessage(t, { deliverAs: "followUp" }),
      setWidget: (c) => { ctx.ui.setWidget(WIDGET, c, { position: "above" }); pi.events.emit("quota-resume:state", { armed: !!ctrl?.armed }); },
      confirm: (t, m) => ctx.ui.confirm(t, m),
      notify: (m) => ctx.ui.notify(m, "info"),
    });
    ctrl.offer(err);
  };
  pi.on("agent_end", async (ev, ctx) => {
    const err = lastError(ev.messages);
    if (err && /quota exceeded/i.test(err) && ctx.mode === "tui") start(ctx, err);
  });
  pi.on("session_shutdown", async () => { ctrl?.clear(); ctrl = undefined; pi.events.emit("quota-resume:state", { armed: false }); });
}
