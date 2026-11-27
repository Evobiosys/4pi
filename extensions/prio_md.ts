// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// 1Prio.md = the 1Prio list in the companion-file layout (TOP / open rows / archive / `# trash` / BOTTOM, same row syntax).
// focus.txt stays as a generated mirror (open rows, one per line) because other tools read its line 1 literally.
import { TOP_DIV, BOT_DIV, isTopDiv, notesToLines } from "./roadmap_blocks.ts";

export type PrioMeta = Record<string, { pin?: boolean; notes?: string; fork?: string }>;

const logRow = (l: string): string => {   // "YYYY-MM-DD HH:MM\ttext" (focus-done.txt / focus-trash.txt) → `- [x] text @stamp`
  const [stamp, ...rest] = l.split("\t");
  return rest.length ? `- [x] ${rest.join("\t")} @${stamp}` : `- [x] ${l}`;
};

/** The file layout: a blank line, open rows, `#archive roadmap` + done rows, `#trash roadmap` + trashed rows — no divider lines. `body` = plain roadmap lines (open rows, done rows, then `# trash` + rows). */
export function layoutPrioMd(body: string[]): string {   // eslint-disable-line
  const open: string[] = [], arch: string[] = [], trash: string[] = [];
  let inTrash = false, cur = open;
  for (let l of body) {
    if (/^#\s*trash\b/i.test(l.trim())) { inTrash = true; cur = trash; continue; }
    if (l.trim() === "") continue;
    const m = /^- \[\s*([xXkK\\]?)\s*\]/.exec(l);
    if (m && (inTrash || m[1] === "\\")) { cur = trash; l = l.replace(/^- \[\s*[xXkK\\]?\s*\]/, "- [\\]"); }   // the bottom section shows [\]
    else if (m) cur = m[1] ? arch : open;
    cur.push(l);
  }
  const out = ["", ...open];
  if (arch.length) out.push("", "#archive roadmap", "", ...arch);
  if (trash.length) out.push("", "#trash roadmap", "", ...trash);
  return out.join("\n").replace(/\n*$/, "\n");
}

/** Read shim: a divider-free 1Prio.md gets the TOP / BOTTOM lines the companion-file readers expect (the archive heading is only a label: [x] marks decide). Old files pass through. */
export const prioShim = (raw: string): string => raw.split("\n").some(isTopDiv) ? raw : [TOP_DIV, ...raw.split("\n").filter(l => !/^#\s*archive\b/i.test(l.trim())).map(l => /^#\s*trash\b/i.test(l.trim()) ? "# trash" : l.replace(/^- \[\s*\\\s*\]/, "- [x]")), BOT_DIV].join("\n");   // [\] reads as a done row for the shared readers

export function buildPrioMd(focusLines: string[], meta: PrioMeta, doneLog: string[], trashLog: string[]): string {
  const open = focusLines.filter(l => l.trim()).map(t => {
    const m = meta[t] ?? {};
    return [`- [ ] ${m.pin ? "#pin " : ""}${m.fork ? `🔗${m.fork} ` : ""}${t}`, ...(m.notes?.trim() ? notesToLines(m.notes) : [])];
  }).flat();
  return layoutPrioMd([...open, ...doneLog.filter(l => l.trim()).map(logRow), "# trash", ...trashLog.filter(l => l.trim()).map(logRow)]);
}

export const mirrorText = (rows: { text: string; done: boolean; suggested?: boolean }[]): string =>
  rows.filter(r => !r.done && !r.suggested).map(r => r.text).join("\n");

/** Lines of an externally edited focus.txt that 1Prio.md does not know yet (they go on top, in that order). */
export const mergeExternalLines = (fileLines: string[], knownTexts: string[]): string[] => {
  const known = new Set(knownTexts);
  return fileLines.map(l => l.trim()).filter(l => l && !known.has(l));
};

const STAMPED = /@\d{4}-\d\d-\d\d(?: \d\d:\d\d(?::\d\d)?)?\s*$/;
const ROW = /^- \[\s*([xXkK\\]?)\s*\]\s?(.*)$/;

/** Cheap per-prompt tidy of a hand-edited 1Prio.md: prose typed into a blank line → open row; `[x]` → archive; `[\]` → trash
 *  (both stamped with `now`); notes stay with their row; old divider files migrate. Returns the canonical text (== `raw` when nothing to do). */
export function normalizePrioMd(raw: string, now: string): string {
  type Kind = "open" | "arch" | "trash";
  const rows: { kind: Kind; lines: string[] }[] = [];
  const stamped = (s: string) => (STAMPED.test(s) ? s : `${s} @${now}`);
  let inTrash = false;
  for (const l of raw.split("\n")) {
    const t = l.trim();
    if (t === "" || /^-{3,}/.test(t) || /^[-─]+\s*[↑↓]\s*[-─]*$/.test(t)) continue;   // blank / old dividers
    if (/^#\s*archive\b/i.test(t)) { inTrash = false; continue; }
    if (/^#\s*trash\b/i.test(t)) { inTrash = true; continue; }
    let m = ROW.exec(t);
    if (m && /^#\s*(archive|trash)\b/i.test(m[2].trim())) continue;   // a heading an older reader turned into a row
    for (let nested = ROW.exec(m ? m[2].trim() : ""); m && !m[1] && nested; nested = ROW.exec(m[2].trim())) m = nested;   // `- [ ] - [x] text`: the inner mark counts
    if (m) {
      const mark = m[1], text = m[2].trim();
      if (inTrash || mark === "\\") rows.push({ kind: "trash", lines: [`- [x] ${stamped(text)}`] });
      else if (mark) rows.push({ kind: "arch", lines: [`- [${mark.toLowerCase() === "k" ? "k" : "x"}] ${stamped(text)}`] });
      else rows.push({ kind: "open", lines: [`- [ ] ${text}`] });
    } else if (rows.length && /^\s/.test(l)) rows[rows.length - 1].lines.push(l.replace(/\s+$/, ""));   // the row's notes
    else rows.push({ kind: "open", lines: [`- [ ] ${t}`] });   // prose typed into a blank line
  }
  const of = (k: Kind) => rows.filter(r => r.kind === k).flatMap(r => r.lines);
  return layoutPrioMd([...of("open"), ...of("arch"), ...(of("trash").length ? ["# trash", ...of("trash")] : [])]);
}
