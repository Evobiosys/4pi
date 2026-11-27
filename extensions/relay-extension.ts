// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Receives text sent by another pi session (~/.pi/scripts/relay_to_session.sh <session-id> "<text>").
// RELAY_MODE "box" (default): the text is placed into the empty input box, the user presses Enter.
// RELAY_MODE "steer" (env PI_RELAY_MODE=steer; any same-user process can then inject text into a running agent): while an agent run is active, pending notes go in as ONE additive steer message (confirmed via the input hook,
//   requeued if unconfirmed after 10 s). Idle: the note waits as a pending line above the editor ("relayed from supersession <sid>: …"); it never
//   touches the input box and never reaches the model by itself. alt+up (pi's dequeue key, when pi's own queue is empty) or alt+shift+up pulls the batch into
//   the EMPTY editor; with a draft present nothing is overwritten.
// Zero system-prompt tokens: timer + widget + key hook only; text enters context only when you send it.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { protectSteer } from "./also_queue.ts";
import { sessionKey } from "./companion_import.ts";
import { PULL_KEY, PULL_KEY_FALLBACK, RELAY_MODE, decideDelivery, decidePull, defaultInbox, draftFor, peek, pending, pendingLabel, shouldAutoSteer, steerText, keyLabel, isPullInput, metaPairPull, requeue, takeAll, takeBatch, usesBox, type Relayed } from "./relay_inbox.ts";

const POLL_MS = 2000;
const STEER_CONFIRM_MS = 10_000;   // a relayed steer not seen by the input hook within this time is put back to pending (pull it with ⌥↑)
const WIDGET = "relay-pending";
const matchKey = (d: string, k: string): boolean => matchesKey(d, k as Parameters<typeof matchesKey>[1]);
const UNDERLINE = (s: string) => `\x1b[4m${s}\x1b[24m`;

export default function (pi: ExtensionAPI) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubInput: (() => void) | undefined;
  let warned = false;
  let delivered = false;                       // box mode: a note was placed in this session: later notes honour the settle delay
  let emptySince: number | null = null;       // box mode: when the box last became empty (null while it holds text)
  let handoverWaiting = false;                // the handover widget owns alt+up while it waits
  let live: { ctx: any; key: string; dir: string; tui?: TUI; msgs: Relayed[] } | undefined;
  let questionOpen = false;                   // the question box replaces the editor and owns alt+up (rank move)
  let running = false;                        // an agent run is active (agent_start .. agent_settled); isIdle() alone is also false during idle compaction / tree summary
  let awaiting: { files: string[]; body: string; at: number; from: string } | undefined;   // auto-steer sent, not yet seen by the input hook
  let steerFailed = false;                    // an auto-steer went unconfirmed in this run: no retry until the next agent_start (no loop)
  let escAt: number | null = null;            // time of the last lone ESC (Option-as-Meta split chord)
  pi.events.on("handover:state", (d: any) => { handoverWaiting = !!d?.writing; });
  pi.events.on("question:state", (d: any) => { questionOpen = !!d?.open; });
  pi.on("agent_start", async () => { running = true; steerFailed = false; });
  pi.on("agent_settled", async () => { running = false; });
  // pi.sendUserMessage is fire-and-forget (errors go to the extension error log, never to a try/catch): confirm delivery here.
  pi.on("input", async (event: any) => {
    if (awaiting && event?.source === "extension" && String(event.text ?? "").includes(awaiting.body)) {
      try { live?.ctx.ui.notify(`relayed from ${awaiting.from}: sent to the running agent as steering`, "info"); } catch { /* stale ctx */ }
      awaiting = undefined;
    }
    return { action: "continue" };
  });

  const pull = (fallbackKey: boolean): "pull" | "draft_present" | "pass" => {
    if (!live) return "pass";
    const { ctx, key, dir } = live;
    let verdict: "pull" | "draft_present" | "pass" = "pass";
    try {
      verdict = decidePull({
        pendingCount: pending(dir, key).length, draft: String(ctx.ui.getEditorText?.() ?? ""), nativeQueued: ctx.hasPendingMessages(),
        overlay: questionOpen || (live.tui?.hasOverlay?.() ?? false), handoverWaiting, fallbackKey,
      });
      if (verdict === "draft_present") ctx.ui.notify("draft present: relayed note stays pending; send or stash the draft first", "info");
      if (verdict === "pull") {
        const msgs = takeAll(dir, key);   // oldest batch = all pending notes for this session, marked delivered
        if (msgs.length) { ctx.ui.setEditorText(draftFor(msgs)); ctx.ui.notify("relayed note is in the input box: edit, then Enter to send or clear it to discard", "info"); }
        refresh();
      }
    } catch { /* stale ctx after reload/shutdown */ }
    return verdict;
  };

  const refresh = () => {
    if (!live) return;
    live.msgs = peek(live.dir, live.key);
    live.tui?.requestRender?.();
  };

  pi.registerShortcut(PULL_KEY_FALLBACK as any, { description: "Pull the pending relayed note into the (empty) input box", handler: () => { pull(true); } });

  pi.on("session_start", async (_e, ctx) => {
    if (timer) clearInterval(timer);
    unsubInput?.();
    const key = sessionKey(ctx.sessionManager.getSessionId() ?? "");
    const dir = defaultInbox();
    live = { ctx, key, dir, msgs: [] };
    if (!usesBox(RELAY_MODE)) {
      try {
        ctx.ui.setWidget(WIDGET, (tui: TUI, theme: any) => {
          if (live) live.tui = tui;
          return {
            invalidate() {},
            render(width: number): string[] {
              const label = pendingLabel(live?.msgs ?? [], keyLabel(PULL_KEY));
              if (!label) return [];
              return [truncateToWidth(theme.fg("dim", label), width), truncateToWidth(theme.fg("dim", `↳ ${UNDERLINE(keyLabel(PULL_KEY))} to edit (${UNDERLINE(keyLabel(PULL_KEY_FALLBACK))} if pi's own queue holds items)`), width)];
            },
          };
        }, { placement: "aboveEditor" });
        unsubInput = ctx.ui.onTerminalInput?.((d: string) => {
          // Terminal.app Option-as-Meta: ⌥↑ arrives split as a lone ESC (already passed on to pi) plus a plain Up
          const pair = metaPairPull(escAt, Date.now(), d);
          escAt = d === "\x1b" ? Date.now() : null;
          if (pair) return pull(pair === "fallback") !== "pass" ? { consume: true } : undefined;
          // fallback key first (it is a superset shape), handled here as well as via registerShortcut: terminals differ in what Option+Shift+Arrow sends
          if (isPullInput(d, true, matchKey)) { const v = pull(true); return v === "pass" ? undefined : { consume: true }; }
          if (isPullInput(d, false, matchKey)) return pull(false) !== "pass" ? { consume: true } : undefined;
          return undefined;
        });
      } catch { /* no UI: nothing to show */ }
    }
    running = false; awaiting = undefined; escAt = null; steerFailed = false;
    timer = setInterval(() => {
      try {
        if (!usesBox(RELAY_MODE)) {
          if (awaiting && Date.now() - awaiting.at > STEER_CONFIRM_MS) {
            const n = requeue(dir, awaiting.files);
            ctx.ui.notify(`relayed note from ${awaiting.from} could not be steered into the run: ${n} back to pending (pull it with ⌥↑)`, "warning");
            awaiting = undefined; steerFailed = true;
          }
          // relays trigger together with steering: a running agent gets the pending notes as one additive steer message
          const n0 = awaiting ? 0 : pending(dir, key).length;
          const busy = running && !steerFailed && !ctx.isIdle();
          if (shouldAutoSteer(n0, !busy, handoverWaiting, questionOpen || (live?.tui?.hasOverlay?.() ?? false))) {
            const { msgs, files } = takeBatch(dir, key);
            if (msgs.length) {
              const body = steerText(msgs);
              awaiting = { files, body, at: Date.now(), from: [...new Set(msgs.map((m) => m.from))].join(", ") };
              pi.sendUserMessage(protectSteer(body, "steer"), { deliverAs: "steer" });
            }
          }
          refresh(); return;
        }
        const draft = String(ctx.ui.getEditorText?.() ?? "");
        const now = Date.now();
        if (draft.trim()) emptySince = null; else if (emptySince === null) emptySince = now;
        const n = pending(dir, key).length;
        const { action } = decideDelivery({ pendingCount: n, draft, idle: ctx.isIdle(), now, emptySince, delivered });
        if (!n) { warned = false; return; }
        if (action === "notify_draft") {
          if (!warned) { ctx.ui.notify(`${n} relayed message(s) wait: the input box holds a draft; they arrive when it is empty`, "info"); warned = true; }
          return;
        }
        if (action !== "deliver") return;
        const msgs = takeAll(dir, key);   // ALL pending notes, oldest first, one text
        if (msgs.length) {
          ctx.ui.setEditorText(draftFor(msgs)); delivered = true; emptySince = null;
          ctx.ui.notify(`relayed from ${[...new Set(msgs.map((m) => m.from))].join(", ")}: in the input box, press Enter to send`, "info");
        }
        warned = false;
      } catch { /* stale ctx after reload/shutdown: the next session_start replaces this timer */ }
    }, POLL_MS);
    timer.unref?.();
  });
  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    timer = undefined; unsubInput?.(); unsubInput = undefined;
    if (awaiting && live) requeue(live.dir, awaiting.files);   // shutdown before confirmation: keep the notes pending
    awaiting = undefined; running = false;
    try { live?.ctx.ui.setWidget(WIDGET, undefined); } catch { /* stale ctx */ }
    live = undefined;
  });
}
