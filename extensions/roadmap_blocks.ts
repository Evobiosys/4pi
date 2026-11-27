// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Shared layout of the per-session companion file (roadmaps/companion_<id>.md; before  roadmap_<id>.md): the
// session's SesPrio line, SesPrio+ items, roadmap, archives, trash and stash in ONE file. Used by theonething, stash, window-title, handover and merge.
//
//   ----------------TOP (above is auto-ordered into roadmap on next prompt)----------
//   - #active  SesPrio <context>, <sub>: [] <step>      the current step: topmost item below TOP
//   - [ ] SesPrio+ item                                 things in progress (- [ ] open · - [p] paused · - [x] ticked)
//   (an empty line instead when the SesPrio part is empty: a spot to type)
//   ----------------SesPrio+ above & Roadmap below-----------------------------------------
//   (empty line: a spot to type a new top row)
//   - [ ] #pin pinned item                              pins sit at the front; new rows go after them; stay until trashed / archived
//   - [ ] planned item @stamp
//     Notes: a note under its title                     (indented continuation lines belong to the row above)
//   - [ ] #omega item                                   #omega anywhere in a row keeps it at the end
//   (empty line: a spot to type a new bottom row)
//   #archive SesPrio+                                   done SesPrio steps / items: - [x] done · - [k] an LLM thinks it is done
//   - [x] step
//   #archive roadmap                                    done roadmap rows, same marks
//   (roadmap trash is NOT kept here: trash_<id>.txt next to this file holds it, plus what once sat in the stash)
//   ----------------stash (below)---------------------------------------------------
//   - [ ] draft  (continuation lines of a multi-line draft: indented two spaces)
//   # fork pi000000_1604~f1 from pi000000_1604 2026-10-16 23:58 (connected)     a /forking section: the fork's OWN SesPrio line, SesPrio+, SesPrio+ archive
//   - #active  SesPrio …                                                        and stash (`stash:` + drafts). The roadmap rows above are shared by the original
//   - [ ] SesPrio+ item                                                         and every fork; the fork session (process key set by companionPath) reads and
//   #archive SesPrio+ / stash:                                                  writes only its own section. `/forking hard` makes a separate companion file instead.
//   ----------------BOTTOM (below is auto-ordered into roadmap on next prompt)----
//
// Text typed above TOP / below BOTTOM (scratch) is ordered into the roadmap on the next prompt.
// Older layouts are read too (plain TOP..BOTTOM roadmap; `-----SesPrio+ (below)-----` / `-----stash (below)-----`
// dividers above BOTTOM; `# active (+)` / `# stash` headings below it) and are rewritten in this layout by the next write.
//
// Readers/writers elsewhere work on a "shim": splitSections() hands them the plain TOP..BOTTOM roadmap (open rows,
// archive rows, `# trash` block) plus the sections as a Tail; withSections()/applySections() lay the new layout back.
// Owners: theonething writes rows, the #active line, SesPrio+ and the session archive; stash-extension writes the stash.
// Each rewrites only its own part through applySections().

import { existsSync, renameSync, appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const bar = (text: string, lead = 16, width = 80) => "-".repeat(lead) + text + "-".repeat(Math.max(3, width - lead - text.length));

export const TOP_DIV = "----------------TOP (above is auto-ordered into roadmap on next prompt)----------";
export const ROAD_DIV = "----------------SesPrio+ above & Roadmap below-----------------------------------------";
export const STASH_DIV = bar("stash (below)");
export const BOT_DIV = "----------------BOTTOM (below is auto-ordered into roadmap on next prompt)----";

export const isTopDiv = (l: string) => { const t = l.trim(); return /^-{3,}TOP\b/i.test(t) || /^[-─]+\s*↑\s*[-─]*$/.test(t); };
export const isBotDiv = (l: string) => { const t = l.trim(); return /^-{3,}BOTTOM\b/i.test(t) || /^[-─]+\s*↓\s*[-─]*$/.test(t); };
// Section dividers count only unindented: an indented draft line that looks like a divider is draft text.
export const isRoadDiv = (l: string) => /^-{3,}\s*(SesPrio\+ above|Roadmap)\b/i.test(l);   // current "SesPrio+ above & Roadmap below"; older "Roadmap below & SesPrio+ above" / "Roadmap (below …)"
export const isStashDiv = (l: string) => /^-{3,}\s*stash\b/i.test(l);
const isOldPlusDiv = (l: string) => /^-{3,}\s*SesPrio\+\s*\(below\)/i.test(l);   // the stage-1 "SesPrio+ (below)" section divider
const isTopEnd = (l: string) => /^-{10,}\s*$/.test(l);   // the plain dash line some older files have below the SesPrio part: ignored, not written any more
const isLegacyPlusHdr = (l: string) => /^#\s*active\b/i.test(l.trim());
const isLegacyStashHdr = (l: string) => /^#\s*stash\s*$/i.test(l.trim());
const isForkHdr = (l: string) => /^#\s*(stash\s+)?fork\s/i.test(l);
const forkIdOf = (hdr: string) => /^#\s*(?:stash\s+)?fork\s+(\S+)/i.exec(hdr)?.[1] ?? "";
const isTrashHdr = (l: string) => /^#\s*trash\b/i.test(l.trim());
const isArchSesHdr = (l: string) => /^#\s*archive\s+SesPrio/i.test(l.trim());
const isArchRoadHdr = (l: string) => /^#\s*archive\b/i.test(l.trim());
const CHECK = /^\s*- \[\s*([xXkKpP]?)\s*\]/;

/** The session's non-roadmap content. plus/sessionItems/stash hold item lines (blank lines dropped; a whitespace-only
 *  continuation line of a draft is kept). */
/** Set on the tail a FORK session sees: its session fields are its own section's; `main` is the original's (kept untouched on write), `before`/`after` the other fork sections. */
export interface ForkView { key: string; hdr: string; main: Session; before: string[]; after: string[] }
export type Session = Pick<Tail, "context" | "sub" | "step" | "notes" | "kids" | "plus" | "sessionItems" | "stash">;
export interface Tail { context: string; sub: string; step: string; notes: string; kids: string; plus: string[]; sessionItems: string[]; stash: string[]; forks: string[]; view?: ForkView }   // notes = the current step's Notes (indented lines under the #active line)
export const emptyTail = (): Tail => ({ context: "", sub: "", step: "", notes: "", kids: "", plus: [], sessionItems: [], stash: [], forks: [] });

// ---- Notes: indented lines under a row ("  Notes: first" / "  more") <-> one string with newlines ----
// A later note line that would read as structure (a checkbox row or a "#" heading) is written with a leading backslash.
const NOTE_ESC = /^(\s*)(?=- |#)/;   // a note line that looks like a checkbox row, a sub-row bullet or a heading gets a backslash
const noteEsc = (l: string) => l.replace(NOTE_ESC, "$1\\");
export const noteUnesc = (l: string) => l.replace(/^(\s*)\\(?=- |#)/, "$1");
export function notesToLines(notes: string | undefined): string[] {
  const L = (notes ?? "").split("\n").map(l => l.trimEnd());
  while (L.length && !L[L.length - 1].trim()) L.pop();
  return L.map((l, k) => "  " + (k === 0 ? "Notes: " + l : noteEsc(l)));
}
export function linesToNotes(lines: string[]): string {
  return lines.map(l => l.replace(/^ {1,2}/, "")).map((l, k) => noteUnesc(k === 0 ? l.replace(/^notes:\s*/i, "") : l)).join("\n").trim();
}

// ---- sub-rows (outline) under a row: "  - text" per level (two more spaces per depth), "☐ "/"☑ " = open / done todo ----
// Item/Tail field `kids` = the lines WITHOUT the base indent: "- a", "  - b" (depth 1), ... A text starting with "[" gets a backslash (it would read as a roadmap checkbox row).
export const isKidLine = (l: string) => /^\s+- /.test(l);
export interface Kid { d: number; t: string; mark: "" | "☐" | "☑" | "☒" }   // ☑ = done, ☒ = an LLM thinks it is done ([k]; merged rows)
export function parseKids(kids: string | undefined): Kid[] {
  return (kids ?? "").split("\n").filter(l => /^( *)- /.test(l)).map(l => {
    const m = /^( *)- (.*)$/.exec(l)!, mk = /^([☐☑☒]) ?/.exec(m[2]);
    return { d: Math.floor(m[1].length / 2), mark: (mk ? mk[1] : "") as Kid["mark"], t: (mk ? m[2].slice(mk[0].length) : m[2]).replace(/^\\\[/, "[") };
  });
}
export function kidsToString(rows: Kid[]): string {
  return rows.filter(r => r.t.trim() || r.mark).map(r => "  ".repeat(r.d) + "- " + (r.mark ? r.mark + " " : "") + r.t.replace(/^\[/, "\\[").trimEnd()).join("\n");
}
export const kidsToLines = (kids: string | undefined): string[] => (kids ?? "").split("\n").filter(l => l.trim()).map(l => "  " + l);
export const linesToKids = (lines: string[]): string => lines.map(l => l.replace(/^ {2}/, "")).join("\n");
/** Indented continuation lines of a row → its Notes lines and its sub-row lines. */
export function splitNoteKid(lines: string[]): { notes: string[]; kids: string[] } {
  const notes: string[] = [], kids: string[] = [];
  for (const l of lines) (isKidLine(l) ? kids : notes).push(l);
  return { notes, kids };
}

// ---- the #active line: "- #active  SesPrio ctx, sub: [] step" (", " inside a field is written "\, ") ----
const escComma = (s: string) => s.replace(/, /g, "\\, ").replace(/: (\[[kxX]?\])/g, ":\\ $1").replace(/^(\[[kxX]?\])/, "\\$1");   // also ": []" / a leading "[]" in a head field, so the step mark stays the only one
const unescComma = (s: string) => s.replace(/\\, /g, ", ").replace(/:\\ (\[[kxX]?\])/g, ": $1").replace(/^\\(\[[kxX]?\])/, "$1");

export function activeToLine(t: { context: string; sub: string; step: string }): string | null {
  const context = t.context.trim(), sub = t.sub.trim(), step = t.step.replace(/\s*\n\s*/g, " ").trim();
  if (!context && !sub && !step) return null;
  const head = sub ? `${escComma(context)}, ${escComma(sub)}` : escComma(context);
  return `- #active  SesPrio ${step ? (head ? `${head}: [] ${step}` : `[] ${step}`) : `${head}:`}`;   // context-only ends with ":", step-only has no head
}

export function parseActive(line: string): { context: string; sub: string; step: string } | null {
  const m = /^-\s*#active\s+SesPrio\s?(.*)$/i.exec(line.trim());
  if (!m) return null;
  const body = m[1];
  let head: string, step: string;
  const mark = /(?:^|:\s)\[[kxX]?\]\s?/.exec(body);   // the step-state mark follows the colon
  if (mark) { head = body.slice(0, mark.index); step = body.slice(mark.index + mark[0].length); }
  else if (body.endsWith(":")) { head = body.slice(0, -1); step = ""; }
  else { const c = body.indexOf(": "); if (c >= 0) { head = body.slice(0, c); step = body.slice(c + 2); } else { head = ""; step = body; } }   // hand-written line without the mark
  const comma = /(?<!\\), /.exec(head);
  const context = comma ? head.slice(0, comma.index) : head, sub = comma ? head.slice(comma.index + 2) : "";
  return { context: unescComma(context).trim(), sub: unescComma(sub).trim(), step: step.trim() };
}

// ---- reading: any supported layout -> shim lines + Tail ----
function splitNew(lines: string[]): { rest: string[]; tail: Tail } {
  const top = lines.findIndex(isTopDiv);
  const road = lines.findIndex((l, i) => isRoadDiv(l) && i > top);
  const bot = lines.findIndex((l, i) => i > road && !/^\s/.test(l) && isBotDiv(l));   // unindented: an indented stash draft line may look like the divider
  const above = top >= 0 ? lines.slice(0, top) : [];
  const tail = emptyTail();
  const prose: string[] = [];
  let noteLines: string[] | null = null;   // collecting the indented lines right under the #active line
  for (const l of lines.slice(top + 1, road)) {
    if (l.trim() === "" || isTopEnd(l)) { noteLines = null; continue; }
    const a = parseActive(l);
    if (a) { tail.context = a.context; tail.sub = a.sub; tail.step = a.step; noteLines = []; }
    else if (noteLines && /^\s/.test(l) && !CHECK.test(l)) { noteLines.push(l); const sp = splitNoteKid(noteLines); tail.notes = linesToNotes(sp.notes); tail.kids = linesToKids(sp.kids); }
    else if (CHECK.test(l)) { tail.plus.push(l); noteLines = null; }
    else { prose.push(l); noteLines = null; }
  }
  const body: Record<"road" | "ses" | "arch" | "trash", string[]> = { road: [], ses: [], arch: [], trash: [] };
  let cur: "road" | "ses" | "arch" | "trash" | "stash" | "forks" = "road";
  for (const l of lines.slice(road + 1, bot >= 0 ? bot : undefined)) {
    if (isForkHdr(l)) { cur = "forks"; tail.forks.push(l); continue; }
    if (cur === "forks") { if (l.trim() !== "") tail.forks.push(l); continue; }
    if (isStashDiv(l)) { cur = "stash"; continue; }
    if (cur !== "stash") {
      if (isArchSesHdr(l)) { cur = "ses"; continue; }
      if (isArchRoadHdr(l)) { cur = "arch"; continue; }
      if (isTrashHdr(l)) { cur = "trash"; continue; }
      if (l.trim() === "") continue;
    } else if (l === "") continue;
    if (cur === "stash") tail.stash.push(l); else if (cur === "ses") tail.sessionItems.push(l.trim()); else body[cur].push(l);
  }
  const rest = [...above, TOP_DIV, ...prose, ...body.road, ...body.arch, ...(body.trash.length ? ["# trash", ...body.trash] : []), BOT_DIV, ...(bot >= 0 ? lines.slice(bot + 1) : [])];
  return { rest, tail };
}

function splitOld(lines: string[]): { rest: string[]; tail: Tail } {   // plain, stage-1 dividers, legacy headings
  const rest: string[] = [], tail = emptyTail();
  let cur: "plus" | "stash" | "lp" | "ls" | null = null;   // lp/ls = legacy heading sections (below BOTTOM)
  let botSeen = false;
  for (const l of lines) {
    if (isOldPlusDiv(l)) { cur = "plus"; continue; }
    if (isStashDiv(l)) { cur = "stash"; continue; }
    if (botSeen && isLegacyPlusHdr(l)) { cur = "lp"; continue; }
    if (botSeen && isLegacyStashHdr(l)) { cur = "ls"; continue; }
    if (cur === "plus" || cur === "stash") {
      if (!/^\s/.test(l) && (isBotDiv(l) || isTopDiv(l))) cur = null;   // the section ends at the next (unindented) divider
      else { if (l !== "") tail[cur].push(l); continue; }
    } else if (cur === "lp" || cur === "ls") {
      if (/^#\s/.test(l)) cur = null;   // legacy section ends at the next heading
      else { if (l !== "") tail[cur === "lp" ? "plus" : "stash"].push(l); continue; }
    }
    if (isBotDiv(l)) botSeen = true;
    rest.push(l);
  }
  return { rest, tail };
}

/** Take the sections out of the file lines: returns the plain TOP..BOTTOM roadmap lines every roadmap reader/writer
 *  already understands (scratch zones included) and the sections as a Tail. */
export function splitSections(lines: string[]): { rest: string[]; tail: Tail } {
  const top = lines.findIndex(isTopDiv);
  const r = lines.some((l, i) => isRoadDiv(l) && i > top) ? splitNew(lines) : splitOld(lines);
  const key = forkKey();
  return key ? { rest: r.rest, tail: viewOf(r.tail, key) } : r;
}

// ---- fork sections: one section per /forking fork inside the shared companion file ----
export const forkKey = (): string => (globalThis as any).__piForkKey || "";
export const setForkKey = (k: string) => { (globalThis as any).__piForkKey = k; };
const pickSession = (t: Session): Session => ({ context: t.context, sub: t.sub, step: t.step, notes: t.notes, kids: t.kids, plus: t.plus, sessionItems: t.sessionItems, stash: t.stash });
/** `forks` lines -> sections (header line + body lines). */
export function forkSections(lines: string[]): { hdr: string; id: string; body: string[] }[] {
  const out: { hdr: string; id: string; body: string[] }[] = [];
  for (const l of lines) { if (isForkHdr(l)) out.push({ hdr: l, id: forkIdOf(l), body: [] }); else if (out.length) out[out.length - 1].body.push(l); }
  return out;
}
const flatSecs = (secs: { hdr: string; body: string[] }[]) => secs.flatMap(s => [s.hdr, ...s.body]);
/** Section body -> session fields (same line shapes as the main SesPrio part: #active line + Notes, `- [ ]` items, `#archive SesPrio+`, `stash:`). */
export function parseSession(body: string[]): Session {
  const t = emptyTail(); let mode: "top" | "ses" | "stash" = "top"; let noteLines: string[] | null = null;
  for (const l of body) {
    if (mode === "stash") { t.stash.push(l); continue; }
    if (/^stash:\s*$/.test(l)) { mode = "stash"; continue; }
    if (isArchSesHdr(l)) { mode = "ses"; noteLines = null; continue; }
    if (l.trim() === "") continue;
    if (mode === "ses") { t.sessionItems.push(l.trim()); continue; }
    const a = parseActive(l);
    if (a) { t.context = a.context; t.sub = a.sub; t.step = a.step; noteLines = []; }
    else if (noteLines && /^\s/.test(l) && !CHECK.test(l)) { noteLines.push(l); const sp = splitNoteKid(noteLines); t.notes = linesToNotes(sp.notes); t.kids = linesToKids(sp.kids); }
    else if (CHECK.test(l)) { t.plus.push(l); noteLines = null; }
  }
  return pickSession(t);
}
export function renderSession(t: Session): string[] {
  const active = activeToLine(t);
  return [...(active ? [active, ...notesToLines(t.notes), ...kidsToLines(t.kids)] : []), ...t.plus, ...(t.sessionItems.length ? ["#archive SesPrio+", ...t.sessionItems] : []), ...(t.stash.length ? ["stash:", ...t.stash] : [])];
}
function viewOf(raw: Tail, key: string): Tail {
  const secs = forkSections(raw.forks), i = secs.findIndex(s => s.id === key);
  const mine = i >= 0 ? parseSession(secs[i].body) : pickSession(emptyTail());
  const hdr = i >= 0 ? secs[i].hdr : `# fork ${key} ${stampNow()}`;
  return { ...mine, forks: [], view: { key, hdr, main: pickSession(raw), before: flatSecs(i >= 0 ? secs.slice(0, i) : secs), after: i >= 0 ? flatSecs(secs.slice(i + 1)) : [] } };
}

export const readTail = (raw: string): Tail => splitSections(raw.split("\n")).tail;

// ---- writing ----
/** Lay `body` (plain roadmap lines: open rows, archive rows, `# trash` block; blank lines ignored) and `tail` out in the
 *  new layout, TOP divider to BOTTOM divider inclusive. */
function renderBody(body: string[], tail: Tail): string[] {
  const prose: string[] = [], road: string[] = [], arch: string[] = [], trash: string[] = [];
  let seenItem = false, inTrash = false, last: "road" | "arch" = "road";
  for (const l of body) {
    if (isTrashHdr(l)) { inTrash = true; continue; }
    if (l.trim() === "") continue;
    if (inTrash) { trash.push(l); continue; }
    const m = CHECK.exec(l);
    if (m) { seenItem = true; last = /[xXkK]/.test(m[1]) ? "arch" : "road"; (last === "arch" ? arch : road).push(l); }
    else if (seenItem && /^\s/.test(l)) (last === "arch" ? arch : road).push(l);   // indented continuation line (the row's Notes): stays with the row above it
    else (seenItem ? road : prose).push(l);   // prose before the first row sits just below TOP (the next prompt turns it into the new top row)
  }
  if (trash.length && trashSink) { trashSink("roadmap trash", trash); trash.length = 0; }   // trash leaves the companion file (kept only when no sink is set)
  const v = tail.view, main: Session = v ? v.main : tail;   // a fork session writes its own section; the original's stays as it was
  const forks = v ? [...v.before, v.hdr, ...renderSession(tail), ...v.after] : tail.forks;
  const active = activeToLine(main);
  const top = [...prose, ...(active ? [active, ...notesToLines(main.notes), ...kidsToLines(main.kids)] : []), ...main.plus];
  return [
    TOP_DIV, ...(top.length ? top : [""]),
    ROAD_DIV, "", ...road, ...(road.length ? [""] : []),
    ...(main.sessionItems.length ? ["#archive SesPrio+", ...main.sessionItems] : []),
    ...(arch.length ? ["#archive roadmap", ...arch] : []),
    ...(trash.length ? ["#trash roadmap", ...trash] : []),
    ...(main.stash.length ? [STASH_DIV, ...main.stash] : []),
    ...forks,
    BOT_DIV,
  ];
}

/** Assemble a whole file from `parts` ([TOP_DIV, body?, BOT_DIV], body in the plain roadmap shape) and `tail`. */
export function withSections(parts: string[], tail: Tail): string {
  return "\n" + renderBody(parts.slice(1, -1).join("\n").split("\n"), tail).join("\n") + "\n";
}

const sameTail = (a: Tail, b: Tail) => a.context === b.context && a.sub === b.sub && a.step === b.step && a.notes === b.notes && a.kids === b.kids
  && a.plus.join("\n") === b.plus.join("\n") && a.sessionItems.join("\n") === b.sessionItems.join("\n") && a.stash.join("\n") === b.stash.join("\n") && a.forks.join("\n") === b.forks.join("\n") && !!a.view === !!b.view;

/** Replace the given parts of the tail in `raw`, leave everything else alone (an older layout is rewritten in the new one).
 *  Returns the new text (== `raw` when nothing changes), or null when the file has content but no BOTTOM divider and
 *  `layBottom` is false (caller falls back). */
export function applySections(raw: string, patch: Partial<Tail>, layBottom: boolean): string | null {
  const all = raw.split("\n");
  const { rest, tail } = splitSections(all);
  const next: Tail = { ...tail, ...patch };
  const isNew = all.some((l, i) => isRoadDiv(l) && i > all.findIndex(isTopDiv));
  const empty = sameTail(tail, emptyTail()) && sameTail(next, emptyTail());
  if (sameTail(tail, next) && (isNew || empty)) return raw;   // already as wanted (nothing to store in an older layout: leave it)
  let lines = rest;
  if (!raw.trim()) lines = ["", TOP_DIV, BOT_DIV];
  else if (!lines.some(isBotDiv)) { if (!layBottom) return null; lines = [...lines, BOT_DIV]; }
  const top = lines.findIndex(isTopDiv);
  const bot = lines.findIndex((l, i) => isBotDiv(l) && i > top);
  const out = [...(top >= 0 ? lines.slice(0, top) : []), ...renderBody(lines.slice(top + 1, bot), next), ...lines.slice(bot + 1)];
  return out.join("\n").replace(/\n*$/, "\n");
}

/** Put `rows` (`- [ ] …` lines) at the top of the roadmap part (the new active roadmap rows); done rows go to the archive.
 *  Everything else — SesPrio line, SesPrio+, stash, scratch zones — stays. */
export function addRows(raw: string, rows: string[]): string {
  const { rest, tail } = splitSections((raw.trim() ? raw : "\n").split("\n"));
  let lines = rest;
  if (!lines.some(isTopDiv)) lines = [TOP_DIV, ...lines];
  if (!lines.some(isBotDiv)) lines = [...lines, BOT_DIV];
  const top = lines.findIndex(isTopDiv), bot = lines.findIndex((l, i) => isBotDiv(l) && i > top);
  const out = [...lines.slice(0, top), ...renderBody([...rows, ...lines.slice(top + 1, bot)], tail), ...lines.slice(bot + 1)];
  return out.join("\n").replace(/^\n*/, "\n").replace(/\n*$/, "\n");
}

// ---- stash drafts <-> bullet lines ----
const DELETED = "[x] ", SUGGESTED = "[k] ";   // marks the stash keeps in the draft text (same strings as stash-extension.ts)

/** Stack → bullet lines: `[k] `/`[x] ` marks become the checkbox; later lines of a multi-line draft are indented two spaces. */
export function stashToLines(items: string[]): string[] {
  const out: string[] = [];
  for (const s of items) {
    const mark = s.startsWith(DELETED) ? "x" : s.startsWith(SUGGESTED) ? "k" : " ";
    const [first, ...more] = (mark === " " ? s : s.slice(DELETED.length)).split("\n");
    out.push(`- [${mark}] ${first}`, ...more.map(l => "  " + l));
  }
  return out;
}

/** Inverse of stashToLines. */
export function linesToStash(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = /^- \[([ xk])\] ?(.*)$/.exec(l);
    if (m) out.push((m[1] === "x" ? DELETED : m[1] === "k" ? SUGGESTED : "") + m[2]);
    else if (out.length && l.startsWith("  ")) out[out.length - 1] += "\n" + l.slice(2);
  }
  return out;
}

// ---- #pin: a pinned open row keeps its INDEX in the open list ----
/** `- [ ] #pin title` (open pinned row). A pinned row that is done / trashed / archived is just a row again. */
export const isPinRow = (l: string) => /^\s*- \[\s*\]\s*#pin\b/i.test(l);

/** Re-seat the pinned items of `prev` at their old indices inside `next` (same items, new order / with new items).
 *  New items and unpinned items flow around the pins; a pin only moves when something above it was removed by the user
 *  (then `prev` already reflects that) or when the user moves it explicitly (then the caller does not anchor).
 *  Items are compared by identity / equality; a pin that is not in `next` any more is ignored. */
export function anchorPins<T>(prev: T[], next: T[], isPin: (t: T) => boolean): T[] {
  const pins = prev.map((t, i) => ({ t, i })).filter(p => isPin(p.t) && next.includes(p.t));
  if (!pins.length) return next;
  const pinned = new Set(pins.map(p => p.t));
  const rest = next.filter(t => !pinned.has(t));
  const at = new Map(pins.map(p => [p.i, p.t]));
  const out: T[] = [];
  let r = 0;
  for (let k = 0; out.length < rest.length + pins.length; k++) {
    if (at.has(k)) { out.push(at.get(k)!); at.delete(k); }
    else if (r < rest.length) out.push(rest[r++]);
    else { const left = [...at.entries()].sort((a, b) => a[0] - b[0]); for (const [, t] of left) out.push(t); break; }   // pins past the end: appended in order
  }
  return out;
}

// ---- pin front / #omega end ----
export const isOmegaRow = (l: string) => /#omega\b/i.test(l);   // anywhere in the row (title or notes)
const lastIndex = <T,>(a: T[], f: (t: T) => boolean) => { for (let i = a.length - 1; i >= 0; i--) if (f(a[i])) return i; return -1; };

/** Order of the open roadmap rows after the auto-order pass. `existing` = rows already in the file (order kept), `top` = new rows
 *  typed above TOP / under the Roadmap divider (go right AFTER the last pinned row), `bottom` = new rows from below BOTTOM (go last,
 *  before the #omega rows). Rows with #omega move to the end (pinned ones stay put); pins keep their index. */
export function orderOpen(existing: string[], top: string[], bottom: string[]): string[] {
  const lp = lastIndex(existing, isPinRow);
  const all = [...existing.slice(0, lp + 1), ...top, ...existing.slice(lp + 1), ...bottom];
  const end = all.filter(r => isOmegaRow(r) && !isPinRow(r));
  const mid = all.filter(r => !(isOmegaRow(r) && !isPinRow(r)));
  // agent rows (#aigen / auto:) above the manual ones, same section: the lowest manual row is the newest one the user set
  const k = lastIndex(mid, isPinRow) + 1, pins = mid.slice(0, k), free = mid.slice(k);
  return [...pins, ...free.filter(isAgentRow), ...free.filter(r => !isAgentRow(r)), ...end];
}
/** Agent-written open row: `#aigen` (legacy `#llm`) or an `auto:` title, judged on the row's first line. */
export const isAgentRow = (r: string) => /#(aigen|llm)\b|\bauto:/i.test(r.split("\n")[0]);

/** Insert one new row into the open rows (`prevOpen`, order kept) at the wanted index, but never above a pinned row and never after
 *  the #omega rows (unless it is one). Returns the new open list. */
export function insertOpen<T>(prevOpen: T[], item: T, wanted: number, isPin: (t: T) => boolean, isOmega: (t: T) => boolean): T[] {
  const lp = lastIndex(prevOpen, isPin), om = prevOpen.findIndex(t => isOmega(t) && !isPin(t));
  let at = isOmega(item) ? prevOpen.length : Math.min(wanted, om >= 0 ? om : prevOpen.length);
  at = Math.max(lp + 1, Math.min(at, prevOpen.length));
  return [...prevOpen.slice(0, at), item, ...prevOpen.slice(at)];
}

// ---- file name: companion_<id>.md (was roadmap_<id>.md) ----
export const companionName = (key: string) => `companion_${key}.md`;
/** Path of a session's companion file inside `dir` (<cwd>/roadmaps). A pre-rename roadmap_<key>.md is renamed on first use, so every
 *  extension of the process resolves the same file. */
export function companionPath(dir: string, key: string): string {
  const fk = /^(.*)~f\d+$/.exec(key);
  if (fk && !existsSync(join(dir, companionName(key)))) { setForkKey(key); return companionFile(dir, fk[1]); }   // a connected fork lives in its original's file (own section)
  setForkKey("");
  return companionFile(dir, key);
}
function companionFile(dir: string, key: string): string {
  const f = join(dir, companionName(key)), old = join(dir, `roadmap_${key}.md`);
  try { if (!existsSync(f) && existsSync(old)) renameSync(old, f); } catch { /* best-effort: the old name keeps working through the next call */ }
  return f;
}
/** Read-only lookup for ANOTHER session's file (merge): the companion file if it exists, else its roadmap_<key>.md, else the companion name. Never renames. */
export function companionPathOf(dir: string, key: string): string {
  const f = join(dir, companionName(key)), old = join(dir, `roadmap_${key}.md`);
  return !existsSync(f) && existsSync(old) ? old : f;
}

// ---- trash file: roadmap trash and deleted stash drafts, out of sight (roadmaps/trash_<id>.txt) ----
export const trashPathFor = (companion: string) => /companion_[^/\\]+\.md$/.test(companion) ? companion.replace(/companion_([^/\\]+)\.md$/, "trash_$1.txt") : companion + ".trash.txt";
export const stampNow = () => { const d = new Date(), p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
/** Append `lines` to the trash file under a stamped heading (`## <kind> <stamp>`). Best-effort. */
export function appendTrash(file: string, kind: string, lines: string[]): void {
  try { mkdirSync(join(file, ".."), { recursive: true }); appendFileSync(file, `## ${kind} ${stampNow()}\n${lines.join("\n")}\n`, "utf8"); } catch { /* best-effort */ }
}
let trashSink: ((kind: string, lines: string[]) => void) | null = null;
/** Run `fn` with the trash sink off: the `# trash` block stays inside the file it is written to (another file keeps its own trash). */
export function keepTrashInFile<T>(fn: () => T): T { const keep = trashSink; trashSink = null; try { return fn(); } finally { trashSink = keep; } }
/** Route the roadmap trash of every layout write in this process into `trashFile` (null = keep it in the companion file). */
export function setTrashFile(trashFile: string | null): void { trashSink = trashFile ? (k, l) => appendTrash(trashFile, k, l) : null; }

// ---- global undo: file snapshots taken by markUndo() just before a stash push / stash delete / save-to-roadmap / archive / trash ----
const undoDir = (file: string) => join(file, "..", ".undo", file.replace(/^.*[/\\]/, "").replace(/\.md$/, ""));
const readOr = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };
/** Snapshot the companion file (call BEFORE the mutation). Identical to the newest snapshot -> skipped. Keeps the last 50. */
export function markUndo(file: string, keepRedo = false): void {
  if (!keepRedo) redoStack(file).length = 0;   // a new operation ends the redo chain
  (globalThis as any).__piLastFileOp = Date.now();   // shared across extensions: ⌃⇧- undoes the file op only when it is newer than the last typed character
  try {
    const d = undoDir(file); mkdirSync(d, { recursive: true });
    const raw = readOr(file), names = readdirSync(d).sort();
    if (names.length && readOr(join(d, names[names.length - 1])) === raw) return;
    writeFileSync(join(d, `${Date.now()}_${String(names.length).padStart(4, "0")}.md`), raw, "utf8");
    for (const n of names.slice(0, Math.max(0, names.length + 1 - 50))) unlinkSync(join(d, n));
  } catch { /* best-effort */ }
}
/** Newest snapshot that differs from the file's current text; it and every newer one are consumed. null = nothing to undo. */
export function popUndo(file: string): string | null {
  try {
    const d = undoDir(file); if (!existsSync(d)) return null;
    const cur = readOr(file), names = readdirSync(d).sort();
    for (let i = names.length - 1; i >= 0; i--) {
      const txt = readOr(join(d, names[i]));
      for (const n of names.slice(i)) unlinkSync(join(d, n));
      if (txt !== cur) return txt;
    }
  } catch { /* best-effort */ }
  return null;
}

// ---- redo (⌃⇧=): what ⌃⇧- just undid comes back; in memory, per file ----
const redoStack = (file: string): string[] => ((globalThis as any).__piRedo ??= new Map<string, string[]>()).get(file) ?? ((globalThis as any).__piRedo.set(file, []), (globalThis as any).__piRedo.get(file));
/** Remember the text an undo is about to replace. */
export function pushRedo(file: string): void { redoStack(file).push(readOr(file)); }
export const hasRedo = (file: string): boolean => redoStack(file).length > 0;
/** The text to restore for a redo (null = nothing to redo). The current text becomes undoable again. */
export function popRedo(file: string): string | null {
  const t = redoStack(file).pop(); if (t === undefined) return null;
  markUndo(file, true); return t;
}
