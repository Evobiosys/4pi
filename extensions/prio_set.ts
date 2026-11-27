// SPDX-License-Identifier: LicenseRef-AMPL-1.0
type PItem = { st: " " | "x" | "p"; t: string };

/** New SesPrio+ texts go on top (given order); a text already present keeps its place and state. */
export function plusToTop(items: PItem[], texts: string[]): PItem[] {
  const have = new Set(items.map(i => i.t));
  const fresh = texts.map(t => t.trim()).filter((t, k, a) => t && !have.has(t) && a.indexOf(t) === k);
  return [...fresh.map(t => ({ st: " " as const, t })), ...items];
}

/** Replace the one line equal to `from` (checklist rows keep their "- [ ] " prefix) with `to`. */
export function swapLine(text: string, from: string, to: string): string {
  return text.split("\n").map(l => (l.replace(/^- \[[ xp]\]\s?/, "") === from ? l.slice(0, l.length - from.length) + to : l)).join("\n");
}

/** prio_set's one thing becomes the session's SesPrio step; a different former step moves on top of SesPrio+ (nothing lost). */
export function applyOneThing(curStep: string, one: string, items: PItem[]): { step: string; plus: PItem[]; changed: boolean } {
  const s = one.trim(), cur = curStep.trim();
  if (!s || s === cur) return { step: cur, plus: items, changed: false };
  const rest = items.filter(i => i.t !== s);
  return { step: s, plus: cur && !rest.some(i => i.t === cur) ? [{ st: " ", t: cur }, ...rest] : rest, changed: true };
}

/** prio_set may replace the 1Prio line only while it still equals the text prio_set itself wrote last; a line you typed or picked stays. */
export const mayReplaceOneThing = (from: string, llmLine: string): boolean => !!from && from === llmLine;

/** Statusline label: first clause (up to , ; : or a bracket pair), at most `n` words, no trailing punctuation. */
export function shortLabel(t: string, n = 4): string {
  const clause = t.split(/[;:]|,(?!\d)|\s\[/)[0];
  return clause.trim().split(/\s+/).filter(Boolean).slice(0, n).join(" ").replace(/[\s,;:.\-]+$/, "");
}
