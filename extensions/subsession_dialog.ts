// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Pure state + rendering for the /sub dialog (subsession-extension.ts). No pi imports: testable with node --test.
export const ROWS = ["text", "context", "archived", "handover", "spawn"] as const;
export type Row = typeof ROWS[number];
export type HandoverInfo = { state: "fresh" | "stale" | "none"; detail: string };
export interface Form { text: string; context: boolean; archived: boolean; handover: boolean; info: HandoverInfo; focus: Row }

/** First line of `subsession.py handover`: "fresh <path> (2h old)" | "stale <path> (<reason>)" | "none". */
export function parseHandoverLine(line: string): HandoverInfo {
  const m = /^(fresh|stale)\s+(.*)$/.exec(line.trim());
  return m ? { state: m[1] as "fresh" | "stale", detail: m[2] } : { state: "none", detail: "" };
}

export const newForm = (prefill: string, info: HandoverInfo): Form =>
  ({ text: prefill, context: false, archived: false, handover: info.state === "fresh", info, focus: "text" });

/** Archived rows and the handover only mean something with context: both stay off (and ignore toggles) while it is off. */
export function toggle(f: Form, row: Row): Form {
  if (row === "context") return { ...f, context: !f.context, archived: f.context ? false : f.archived };
  if (row === "archived" && f.context) return { ...f, archived: !f.archived };
  if (row === "handover" && f.context && f.info.state !== "none") return { ...f, handover: !f.handover };
  return f;
}

export function move(f: Form, step: 1 | -1): Form {
  return { ...f, focus: ROWS[(ROWS.indexOf(f.focus) + step + ROWS.length) % ROWS.length] };
}

/** argv tail for `subsession.py spawn` (empty mode: no context flags, handover off). */
export function spawnArgs(parent: string, f: Form): string[] {
  return ["spawn", "--parent", parent, "--task", f.text.trim(),
    ...(f.context ? ["--with-context"] : []), ...(f.context && f.archived ? ["--archived"] : []),
    "--handover", f.context && f.handover ? "on" : "off"];
}

const U = (s: string) => `\x1b[4m${s}\x1b[24m`;   // clickable = underlined
const box = (on: boolean) => (on ? "[x]" : "[ ]");
const LINE_OF: Record<Row, number> = { text: 1, context: 2, archived: 4, handover: 5, spawn: 6 };   // render() line index per row

export function render(f: Form): string[] {
  const mark = (r: Row) => (f.focus === r ? "›" : " ");
  const h = f.info.state === "none" ? "no HANDOVER-*.txt in the parent project" : `${f.info.state}: ${f.info.detail}`;
  const lines = [
    "New sub-session under this one (empty: it gets only your instructions + the report-up protocol)",
    `${mark("text")} Instructions: ${f.text}${f.focus === "text" ? "▏" : ""}`,
    `${mark("context")} ${U(`${box(f.context)} include open roadmap items + context from top sessions`)}`,
    "  Advanced",
    `${mark("archived")}   ${U(`${box(f.archived)} also archived rows`)}${f.context ? "" : "  (needs context)"}`,
    `${mark("handover")}   ${U(`${box(f.handover)} share last handover`)}  ${h}`,
    `${mark("spawn")} ${U("[ ⏎ Spawn ]")}   Tab/↑↓ move · Space toggle · Esc cancel`,
  ];
  return lines;
}

/** Local click coordinates (0-based line) -> the row under the click, if any. */
export function hitRow(y: number): Row | undefined {
  return ROWS.find(r => LINE_OF[r] === y);
}
