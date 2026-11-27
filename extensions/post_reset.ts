// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Pure logic for post-reset-extension: read the 5h reset time from the usage cache (anthropic_usage.json,
// written by a usage script). No pi imports, so it tests without a TUI.
import { OFFSET_MS } from "./quota_resume.ts";

export interface Usage { seen: number; windows: { label: string; used: number; resets_at: number }[] }

export const MAX_CACHE_AGE_S = 600;

export function usageFresh(u: Usage | undefined, now: number): boolean {
  return !!u && now / 1000 - u.seen <= MAX_CACHE_AGE_S;
}

/** Epoch ms of the running 5h window's reset, rounded up to the full minute (the API reports x:59.65), + 1 min; undefined when no window is running (nothing to wait for). */
export function resetAtFromUsage(u: Usage | undefined, now: number): number | undefined {
  // Some plans have no 5h limit at all (no "5h" entry; an idle 5h window still appears elsewhere, with resets_at 0): /post then waits for the weekly reset.
  const w = u?.windows?.find((x) => x.label === "5h") ?? u?.windows?.find((x) => x.label === "weekly");
  if (!w || !(w.resets_at * 1000 > now)) return undefined;
  return Math.ceil(Math.round(w.resets_at * 1000) / 60_000) * 60_000 + OFFSET_MS;
}

/** pi splits a command from its arguments only at a space, so "/post\n<text>" (newline right after the command) reaches the model as plain text.
 *  Returns the command and its text for that case. Also catches /post at column 0 of a LATER line (the user writes a remark first, then the command):
 *  what follows is held, the words before it come back as `preface`. Indented or mid-line "/post" (quoted, pasted screen text) never triggers.
 *  undefined for everything pi already dispatches itself or that is no post command. */
export function splitPostCommand(input: string): { cmd: "post" | "pending"; text: string; preface?: string } | undefined {
  const m = /^\s*\/(post|pending)[\t\r\n]([\s\S]*)$/.exec(input);
  if (m) return { cmd: m[1] as "post" | "pending", text: m[2].trim() };
  const later = /^([\s\S]*?\S[\s\S]*?)\n\/(post|pending)[ \t\r\n]([\s\S]*)$/.exec(input);
  if (!later || /^\s*\//.test(later[1])) return undefined;
  return { cmd: later[2] as "post" | "pending", text: later[3].trim(), preface: later[1].trim() };
}
