// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Visual continuation after a handover: the new session still shows the previous session's conversation,
 * but only as a display-only custom message. The `context` hook strips it before every LLM call, so the model sees the
 * handover alone: context benefit and token cost stay, the transcript reads as one run.
 */
export const HISTORY_TYPE = "handover-history";
export interface Turn { role: "user" | "assistant"; text: string }
export const DEFAULT_BUDGET = 60_000;   // bytes of text kept in the session file (disk only, never tokens)

/** The line the handover file carries so the fresh session finds its predecessor's log. */
export const historyLine = (sessionFile: string): string => `HISTORY_FROM ${sessionFile}`;
export const historyPathIn = (raw: string): string | undefined => /^HISTORY_FROM (.+?)\s*$/m.exec(raw)?.[1];

const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n") : "";

/** User + assistant text of a pi session log, oldest first, newest turns kept within `budget` bytes. */
export function transcriptOf(jsonl: string, budget = DEFAULT_BUDGET): Turn[] {
  const turns: Turn[] = [];
  for (const l of jsonl.split("\n")) {
    let d: any; try { d = JSON.parse(l); } catch { continue; }
    const m = d?.type === "message" ? d.message : undefined;
    if (m?.role !== "user" && m?.role !== "assistant") continue;
    const text = textOf(m.content).trim();
    if (text) turns.push({ role: m.role, text });
  }
  let used = 0, from = turns.length;
  while (from > 0 && used + turns[from - 1].text.length <= budget) used += turns[--from].text.length;
  return turns.slice(from);
}

/** `context` hook body: the model never sees the history message. */
export const withoutHistory = <T extends { role?: string; customType?: string }>(messages: T[]): T[] =>
  messages.filter(m => !(m.role === "custom" && m.customType === HISTORY_TYPE));
