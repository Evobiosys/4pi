// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Pure logic for /also (side-channel notes while the orchestrator works) and for additive steering.
// Ledger: <dir>/<sid>.json = JSON array of items; every change rewrites the file atomically (tmp + rename); items are never removed.
// Status flow: triage -> (asking) -> ready -> delivered -> acked.  "failed" is not a status: a failed triage delivers the raw note.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Status = "triage" | "asking" | "ready" | "delivered" | "acked";
export interface AlsoItem { id: number; text: string; ts: number; status: Status; brief?: string; raw?: boolean; nudges: number }
export type Triage = { questions: string[]; brief: string; failed?: boolean };

export const defaultDir = (): string => join(homedir(), ".pi", "run", "also");
export const validSid = (s: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(s);
const file = (dir: string, sid: string): string => {
  if (!validSid(sid)) throw new Error(`invalid session id: ${sid}`);
  return join(dir, `${sid}.json`);
};

export function load(dir: string, sid: string): AlsoItem[] {
  const f = file(dir, sid);
  if (!existsSync(f)) return [];
  try { const v = JSON.parse(readFileSync(f, "utf8")); return Array.isArray(v) ? v : []; } catch { return []; }
}

function save(dir: string, sid: string, items: AlsoItem[]): void {
  mkdirSync(dir, { recursive: true });
  const f = file(dir, sid);
  const tmp = `${f}.tmp${process.pid}`;
  writeFileSync(tmp, JSON.stringify(items, null, 1));
  renameSync(tmp, f);
}

export function addItem(dir: string, sid: string, text: string): AlsoItem {
  const items = load(dir, sid);
  const it: AlsoItem = { id: items.reduce((m, i) => Math.max(m, i.id), 0) + 1, text, ts: Date.now(), status: "triage", nudges: 0 };
  items.push(it);
  save(dir, sid, items);
  return it;
}

export function setStatus(dir: string, sid: string, id: number, status: Status, extra: Partial<Pick<AlsoItem, "brief" | "raw" | "nudges">>): void {
  const items = load(dir, sid);
  const it = items.find((i) => i.id === id);
  if (!it) return;
  it.status = status;
  Object.assign(it, extra);
  save(dir, sid, items);
}

export const openItems = (items: AlsoItem[]): AlsoItem[] => items.filter((i) => i.status !== "acked");
export const readyItems = (items: AlsoItem[]): AlsoItem[] => items.filter((i) => i.status === "ready");
export const unconfirmed = (items: AlsoItem[]): AlsoItem[] => items.filter((i) => i.status === "delivered");

// Ids of delivered items the assistant text confirms with a line such as "also #3: done".
export function ackFrom(items: AlsoItem[], text: string): number[] {
  const seen = new Set<number>();
  for (const m of text.matchAll(/also\s*#\s*(\d+)/gi)) seen.add(Number(m[1]));
  return unconfirmed(items).filter((i) => seen.has(i.id)).map((i) => i.id);
}

// ---- steering protection: a mid-run steer is ADDITIVE unless the user says so explicitly ----
const INTERRUPT = /^\s*(now|stop|interrupt|abort)\s*:\s*|^\s*!!\s*/i;
export const isInterrupt = (t: string): boolean => INTERRUPT.test(t);
const WRAP = "STEERING; add-on: not a replacement, keep going with your current task, finish it, and also handle THIS:\n\n";

export function protectSteer(text: string, behavior: "steer" | "followUp" | undefined, running = true): string {
  if (behavior !== "steer" || !running) return text; // no task in flight: nothing to add onto, send plain
  if (text.trimStart().startsWith("/")) return text;
  if (isInterrupt(text)) return text.replace(INTERRUPT, "");
  if (/^(steering[:;] add-on|\[add-on|relayed from )/i.test(text)) return text; // relayed notes carry their own header line
  return WRAP + text;
}

// ---- messages that reach the orchestrator ----
export function deliveryText(it: AlsoItem): string {
  return [
    `also #${it.id} (side note from the user, condensed by a helper subagent${it.raw ? "; helper failed, this is their raw text" : ""}).`,
    "This is ADDITIVE: do not abandon, drop or restart your current task. Keep going with it and fold this in (plan it next to the current work).",
    `Note: ${it.brief ?? it.text}`,
    `In your final report include one line "also #${it.id}: done" or "also #${it.id}: not done (reason)". You may not declare the whole job done before this note is handled.`,
  ].join("\n");
}

export function nudgeText(items: AlsoItem[]): string {
  const ids = unconfirmed(items).map((i) => `also #${i.id}`).join(", ");
  return `Before you finish: ${ids} still lack a confirmation line. Handle each (do it, or say why not) and put one line per note in your final report, e.g. "also #N: done".`;
}

// ---- triage subagent prompts ----
const JSON_SHAPE = '{"questions": ["<question>", ...], "brief": "<text>"}';
export function triagePrompt(note: string, mainTask: string): string {
  return [
    "You triage a side note that the user typed while an orchestrator agent is busy on a main task. You never do the work yourself.",
    `Main task (context only): ${mainTask || "(unknown)"}`,
    `Side note: ${note}`,
    "If the note is clear enough to act on, return no questions and a brief: 1-4 terse imperative lines the orchestrator can execute, paths and names verbatim. The brief covers only the side note, never the main task.",
    "If something essential is ambiguous, return at most 3 short questions for the user and an empty brief.",
    `Reply with JSON only, no prose: ${JSON_SHAPE}`,
  ].join("\n");
}

export function finalPrompt(note: string, mainTask: string, qa: { q: string; a: string }[]): string {
  return [
    "You condense a side note plus the user's answers into a brief for an orchestrator agent. You never do the work yourself.",
    `Main task (context only): ${mainTask || "(unknown)"}`,
    `Side note: ${note}`,
    ...qa.map((x) => `Q: ${x.q}\nA: ${x.a || "(no answer)"}`),
    "Return no questions and a brief: 1-4 terse imperative lines the orchestrator can execute, paths and names verbatim. The brief covers only the side note, never the main task.",
    `Reply with JSON only, no prose: ${JSON_SHAPE}`,
  ].join("\n");
}

export function parseTriage(out: string, raw: string): Triage {
  const m = out.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const v = JSON.parse(m[0]);
      const questions = Array.isArray(v.questions) ? v.questions.map(String).filter(Boolean).slice(0, 3) : [];
      const brief = typeof v.brief === "string" ? v.brief.trim() : "";
      if (questions.length || brief) return { questions, brief };
    } catch { /* fall through to raw */ }
  }
  return { questions: [], brief: raw, failed: true };
}

// ---- widget above the editor ----
const LABEL: Record<Status, string> = { triage: "helper reading it", asking: "asking you", ready: "ready, joins at the next step", delivered: "with the orchestrator, awaiting confirmation", acked: "done" };
export function widgetLines(items: AlsoItem[]): string[] {
  return openItems(items).map((i) => `📎 also #${i.id} · ${LABEL[i.status]} · ${i.text.replace(/\s+/g, " ").slice(0, 70)}`);
}
