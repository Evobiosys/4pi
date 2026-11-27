// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Archive of model choices: one JSON line per model change in ~/.pi/agent/tier-choices.jsonl.
 * Pure Node, no pi imports; never touches LLM context. Append-only, tail read on demand, rotation at MAX_LINES.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CHOICES_FILE = join(homedir(), ".pi", "agent", "tier-choices.jsonl");
export const MAX_LINES = 2000;
const TAIL_BYTES = 512 * 1024;

export interface ModelRef { provider: string; id: string }
export interface ChoiceRecord {
  at: string; source: string; tier?: string; provider: string; id: string; name: string;
  previous: ModelRef | null; status: string; reasoning: string[];
}

const isRef = (x: any): x is ModelRef => !!x && typeof x.provider === "string" && typeof x.id === "string";
const isRecord = (x: any): x is ChoiceRecord => !!x && typeof x === "object" && typeof x.at === "string" && isRef(x);

/** Line counts per file, so appends stay O(1); recounted from disk at rotation time (several sessions may append). */
const counts = new Map<string, number>();
const countLines = (path: string): number => { try { return readFileSync(path, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };

function rotate(path: string, at: string): void {
  const day = at.slice(0, 10) || "undated";
  let n = 0, dest = path.replace(/\.jsonl$/, `.${day}.jsonl`);
  while (existsSync(dest)) dest = path.replace(/\.jsonl$/, `.${day}-${++n}.jsonl`);
  renameSync(path, dest);
  counts.set(path, 0);
}

/** Append one record; rotate once the file reaches `max` lines. Best effort: returns false instead of throwing. */
export function appendChoice(rec: ChoiceRecord, path = CHOICES_FILE, max = MAX_LINES): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (!counts.has(path)) counts.set(path, countLines(path));
    appendFileSync(path, JSON.stringify(rec) + "\n", { mode: 0o600 });
    const n = (counts.get(path) ?? 0) + 1;
    counts.set(path, n);
    if (n >= max) { if (countLines(path) >= max) rotate(path, rec.at); else counts.set(path, countLines(path)); }
    return true;
  } catch { return false; }
}

/** Last `n` records, newest first. Reads only the file tail; corrupt/partial lines are skipped; missing file = empty. */
export function readChoices(n = 10, path = CHOICES_FILE): ChoiceRecord[] {
  let text = "";
  if (!(n >= 1)) return [];
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size, len = Math.min(size, TAIL_BYTES), buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
      if (size > len) text = text.slice(text.indexOf("\n") + 1); // first line is cut
    } finally { closeSync(fd); }
  } catch { return []; }
  const out: ChoiceRecord[] = [];
  for (const line of text.split("\n").reverse()) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (isRecord(r)) out.push(r); } catch { /* corrupt line: skip */ }
    if (out.length >= n) break;
  }
  return out;
}

/** `/choices` listing: numbered, newest first. */
export function formatChoices(list: ChoiceRecord[]): string {
  if (!list.length) return "no model choices recorded yet";
  return list.map((r, i) => `${i + 1}. ${r.at.slice(0, 16).replace("T", " ")} · ${r.source} · ${r.name || r.id} (${r.provider}/${r.id})${r.status && r.status !== "ok" ? ` · ${r.status}` : ""}`).join("\n");
}

export type BackTarget = { ref: ModelRef; error?: undefined } | { ref?: undefined; error: string };

/**
 * `/back` = the model before the current change (previous of the newest record that points elsewhere than the current model);
 * `/back N` = the model of the Nth entry of the /choices list (default listing size 10, any N within the archive tail).
 */
export function backTarget(newestFirst: ChoiceRecord[], current: ModelRef | undefined, n?: number): BackTarget {
  if (n !== undefined) {
    if (!Number.isInteger(n) || n < 1 || n > newestFirst.length) return { error: `/back ${n}: out of range (${newestFirst.length} choice(s) recorded; see /choices)` };
    const r = newestFirst[n - 1];
    return { ref: { provider: r.provider, id: r.id } };
  }
  const prev = newestFirst.map((r) => r.previous).find((p): p is ModelRef => isRef(p) && !(p.provider === current?.provider && p.id === current?.id));
  return prev ? { ref: prev } : { error: "/back: no previous model recorded" };
}

/** Record builder for a model_select event: `source` is the command text, or ctrl+l / model when no command was running. */
export function recordFor(model: { provider: string; id: string; name?: string }, previous: ModelRef | null | undefined, extra: { source: string; tier?: string; status?: string; reasoning?: string[]; at?: string }): ChoiceRecord {
  return {
    at: extra.at ?? new Date().toISOString(), source: extra.source, ...(extra.tier ? { tier: extra.tier } : {}),
    provider: model.provider, id: model.id, name: model.name ?? model.id,
    previous: previous && isRef(previous) ? { provider: previous.provider, id: previous.id } : null,
    status: extra.status ?? "ok", reasoning: extra.reasoning ?? [],
  };
}
