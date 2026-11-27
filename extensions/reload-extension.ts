// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /rel [text] — wait until the session is completely quiet (turn, tools, queued messages), reload, then send <text> as the next prompt.
 * Plain text is wrapped so the next report covers both the previous prompt and this one (steering-style); "/" commands stay untouched.
 *
 * "/reload" stays pi's built-in (it cannot be overridden); "/rel" works with or without text. The text survives the extension teardown in a globalThis slot and is sent
 * from session_start (reason "reload") of the fresh extension instance. Text starting with "/" runs as a command (`/rel /handover fab go`).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { waitUntilQuiet } from "./handover_wait.ts";

const SLOT = Symbol.for("pi-ext.reload.pending");
type Slot = { [SLOT]?: string };
const SEND_DELAY_MS = 300;   // let other session_start handlers (stash unstash) settle first

/** sendUserMessage skips extension commands unless told to: "/rel /handover fab go" reached the model as plain text before. */
export const sendOptions = (text: string): { expandPromptTemplates: boolean } => ({ expandPromptTemplates: text.startsWith("/") });

export const WAIT_TEXT = "Reloading when done";
const PREV_MAX = 300;

/** Text for the post-reload turn: plain text names the previous prompt and asks for one report on both (steering-style); "/" commands and a missing previous prompt stay untouched. */
export const wrapAfterReload = (text: string, prev: string): string => {
  const p = prev.trim().replace(/\s+/g, " ");
  if (!p || text.startsWith("/")) return text;
  const cut = p.length > PREV_MAX ? p.slice(0, PREV_MAX) + "…" : p;
  return `[/rel: the previous prompt finished, pi reloaded, now the next one]\nPrevious prompt (answered above): ${cut}\nNext prompt: ${text}\nReport on both: the result of the previous prompt and of this one.`;
};

/** Newest user message text of the session entries ("" when none). */
export const lastUserPrompt = (entries: any[]): string => {
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i]?.type === "message" ? entries[i].message : undefined;
    if (m?.role !== "user") continue;
    const c = m.content;
    const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n") : "";
    if (t.trim()) return t;
  }
  return "";
};

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (e) => {
    const g = globalThis as Slot;
    const text = g[SLOT];
    if (e.reason !== "reload" || !text) return;
    delete g[SLOT];
    setTimeout(() => { try { pi.sendUserMessage(text, sendOptions(text)); } catch { /* session gone */ } }, SEND_DELAY_MS);
  });

  const handler = async (args: string, ctx: any) => {
    const text = args.trim();
    const entries = (): any[] => { try { return ctx.sessionManager?.getEntries?.() ?? []; } catch { return []; } };
    const prev = lastUserPrompt(entries());   // read before the wait: the prompt this /rel follows
    const show = (t: string | undefined) => {
      ctx.ui?.setStatus?.("rel", t);
      ctx.ui?.setWidget?.("rel", t ? [`${t}: ${text || "(reload only)"}`] : undefined, { placement: "aboveEditor" });
    };
    await waitUntilQuiet({ waitForIdle: () => ctx.waitForIdle(), isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages() }, show, undefined, WAIT_TEXT);
    if (text) (globalThis as Slot)[SLOT] = wrapAfterReload(text, lastUserPrompt(entries()) || prev);
    (globalThis as Record<symbol, unknown>)[Symbol.for("pi-ext.reload.unstash")] = true;   // stash-extension unstashes the newest draft after /rel
    await ctx.reload();
  };
  // "reload" conflicts with the built-in command (pi runs extension commands before input hooks, so no rewrite is possible).
  pi.registerCommand("rel", { description: "Reload, then send the text after it as a prompt", handler });
}
