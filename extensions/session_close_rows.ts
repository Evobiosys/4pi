// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Open items of a session's companion file (layout: roadmap_blocks.ts) for the session-close guard:
//   SesPrio+ `- [ ]`/`- [p]` · roadmap `- [ ]`/`- [p]` · stash drafts without a mark; `- [x]`/`- [k]` rows never count.
// Row tags: `#handover-intended` (the user continues it in another session: resolved for the close check),
//           `#check:local|haiku|sonnet` (which checker verifies "is it done", session_close_check.ts).

import { existsSync, readFileSync } from "node:fs";
import { applySections, isBotDiv, isRoadDiv, isTopDiv, linesToStash, splitSections } from "./roadmap_blocks.ts";

export type Section = "SesPrio+" | "roadmap" | "stash" | "pinned prompt";
export type Checker = "local" | "haiku" | "sonnet";
export type Verdict = "done" | "open" | "unsure";
export interface OpenItem {
  section: Section;
  mark: " " | "p";
  line: string;          // the row's first file line, exactly (how markKept finds it again)
  text: string;          // row text without the checkbox; stash drafts keep their later lines joined with "\n"
  notes: string[];       // indented continuation lines under a roadmap row (Notes, sub-rows)
  checker?: Checker;
  handoverIntended: boolean;
}

const ROW = /^- \[([ pP])\] ?(.*)$/;
const CHECKER = /#check:(local|haiku|sonnet)\b/i;
const HANDOVER = /#handover-intended\b/i;

function item(section: Section, line: string, text: string, mark: OpenItem["mark"], notes: string[] = []): OpenItem {
  const hay = [text, ...notes].join("\n");
  const c = CHECKER.exec(hay)?.[1].toLowerCase() as Checker | undefined;
  return { section, mark, line, text, notes, checker: c, handoverIntended: HANDOVER.test(hay) };
}

/** Every open row of the companion text, `#handover-intended` ones included (flagged). */
export function collectItems(raw: string): OpenItem[] {
  const { rest, tail } = splitSections(raw.split("\n"));
  const out: OpenItem[] = [];
  for (const l of tail.plus) {
    const m = ROW.exec(l);
    if (m) out.push(item("SesPrio+", l, m[2], m[1].toLowerCase() as OpenItem["mark"]));
  }
  const top = rest.findIndex(isTopDiv), bot = rest.findIndex((l, i) => i > top && isBotDiv(l));
  const road = rest.slice(top + 1, bot >= 0 ? bot : undefined);
  for (let i = 0; i < road.length; i++) {
    const m = ROW.exec(road[i]);
    if (!m) continue;
    const notes: string[] = [];
    while (i + 1 < road.length && /^\s+\S/.test(road[i + 1])) notes.push(road[++i]);
    out.push(item("roadmap", road[i - notes.length], m[2], m[1].toLowerCase() as OpenItem["mark"], notes));
  }
  let cur: string[] | null = null;
  const groups: string[][] = [];
  for (const l of tail.stash) { if (/^- \[[ xk]\]/.test(l)) groups.push((cur = [l])); else if (cur) cur.push(l); }
  for (const g of groups) {
    if (!/^- \[ \]/.test(g[0])) continue;
    const [text] = linesToStash(g);
    out.push(item("stash", g[0], text, " "));
  }
  return out;
}

const PINS_ENTRY = "prompt-sidebar-pins";   // customType of prompt-sidebar-extension.ts; data = Pin[], the last entry is the current list
const PREVIEW_CHARS = 100;

/** Currently pinned prompts of a session log (a pin = the user has not read that response yet); [] when none or unreadable. */
export function readPins(sessionFile: string | undefined): { id: string; text: string }[] {
  if (!sessionFile || !existsSync(sessionFile)) return [];
  let pins: unknown = [];
  try {
    for (const l of readFileSync(sessionFile, "utf8").split("\n")) {
      if (!l.includes(PINS_ENTRY)) continue;
      try { const e = JSON.parse(l); if (e?.customType === PINS_ENTRY && Array.isArray(e.data)) pins = e.data; } catch { /* partial line */ }
    }
  } catch { /* unreadable log */ }
  return (pins as any[]).filter(p => p && typeof p.text === "string");
}

/** Pinned prompts as open items: never checked for done, never marked [k]. */
export const pinnedItems = (sessionFile: string | undefined): OpenItem[] =>
  readPins(sessionFile).map(p => {
    const text = p.text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
    return { section: "pinned prompt", mark: " ", line: "", text, notes: [], handoverIntended: false };
  });

/** What the close check looks at: open rows minus those the user will continue elsewhere. */
export const openForClose = (raw: string): OpenItem[] => collectItems(raw).filter(i => !i.handoverIntended);


/** `raw` with the given items marked `- [k]` (an LLM thinks it is done; the user confirms → [x]); `mark: "x"` = the user ticked them directly. Each item hits only its first matching line. */
export function markKept(raw: string, items: OpenItem[], mark: "k" | "x" = "k"): string {
  if (!items.length) return raw;
  const toK = (l: string) => l.replace(/^- \[[ pP]\]/, `- [${mark}]`);
  const take = (lines: string[], it: OpenItem) => { const i = lines.indexOf(it.line); if (i < 0) return lines; const c = lines.slice(); c[i] = toK(c[i]); return c; };
  const { tail } = splitSections(raw.split("\n"));
  let plus = tail.plus, stash = tail.stash;
  for (const it of items) {
    if (it.section === "SesPrio+") plus = take(plus, it);
    else if (it.section === "stash") stash = take(stash, it);
  }
  let text = raw;
  if (plus !== tail.plus || stash !== tail.stash) text = applySections(raw, { plus, stash }, true) ?? raw;
  const roadItems = items.filter(i => i.section === "roadmap");
  if (!roadItems.length) return text;
  let lines = text.split("\n");
  const top = lines.findIndex(isTopDiv), road = lines.findIndex((l, i) => isRoadDiv(l) && i > top);
  const from = road >= 0 ? road : top, to = lines.findIndex((l, i) => i > from && isBotDiv(l));
  for (const it of roadItems) {
    const i = lines.findIndex((l, k) => k > from && (to < 0 || k < to) && l === it.line);
    if (i >= 0) { lines = lines.slice(); lines[i] = toK(lines[i]); }
  }
  return lines.join("\n");
}

/** Popup body lines: up to 5 items as `[section] first line (verdict)`, then `… and N more`. */
const TAG = /(^|\s)#[a-z][\w:-]*/gi, STAMP = /\s*@\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?/g;

/** Row text as the user wrote it: no #tags, no `auto:` prefix, no pasted `- [k]` checkbox, no @stamp. */
export function cleanTitle(text: string): string {
  return text.split("\n")[0].replace(STAMP, "").replace(TAG, " ").replace(/^\s*auto:\s*/i, "").replace(/^\s*-\s*\[[ xkpXKP]\]\s*/, "").replace(/\s+/g, " ").trim();
}

/** Popup body: `summary` = clean titles only; `details` (behind "▸ Details") adds section, verdict, tags, stamp.
 *  A truncated copy of another row (theonething sometimes leaves one) is folded into the longer row. */
export function popupLines(left: { item: OpenItem; verdict: Verdict }[]): { summary: string[]; details: string[]; all: { summary: string[]; details: string[]; hidden: number }; rows: { title: string; detail: string; item: OpenItem }[] } {
  const rows = left.map(({ item, verdict }) => {
    const first = item.text.split("\n")[0];
    return { item, title: cleanTitle(first) || first.trim(), section: item.section, verdict,
      tags: (first.match(TAG) ?? []).map(t => t.trim()), stamp: (first.match(STAMP) ?? []).map(t => t.trim()) };
  });
  const kept = rows.filter((r, i) => !rows.some((o, j) => j !== i && o.title !== r.title && o.title.startsWith(r.title))
    && rows.findIndex(o => o.title === r.title) === i);
  const sum = (r: typeof kept[number]) => `• ${r.title.slice(0, 120)}`;
  const det = (r: typeof kept[number]) => [`▾ ${r.title.slice(0, 120)}`, `    ${[r.section, r.verdict, r.tags.join(" "), r.stamp.join(" ")].filter(Boolean).join(" · ")}`];
  const shown = kept.slice(0, 5), hidden = kept.length - shown.length, more = hidden > 0 ? [`… and ${hidden} more`] : [];
  return {
    summary: [...shown.map(sum), ...more],
    details: [...shown.flatMap(det), ...more],
    all: { summary: kept.map(sum), details: kept.flatMap(det), hidden },
    rows: kept.map(r => ({ title: r.title.slice(0, 120), detail: det(r)[1].trim(), item: r.item })),
  };
}

/** Comparable form of a row title: cleanTitle, lower-case, letters and digits only. */
export const rowKey = (text: string): string => cleanTitle(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** True when a roadmap row's text is one of the rows the close guard found open (equal keys, or one a truncated copy of the other). */
export function isHighlighted(keys: string[], text: string): boolean {
  const k = rowKey(text);
  return k.length > 0 && keys.some(h => h === k || (Math.min(h.length, k.length) >= 12 && (h.startsWith(k) || k.startsWith(h))));
}
