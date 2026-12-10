// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// Prompt journal core (pure + small fs store). Every submitted prompt is written to disk BEFORE any command handler or
// queue consumes it; a prompt counts as safe once a later user message in the session contains it, it is still in the
// input box, or Jakob dismissed it. Spec: DEVLOG/prompt_journal/spec.txt (Jakob 2026-12-10: lost "/fab" + TrustWeb prompts).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type JournalRec =
  | { k: "submit"; id: string; ts: number; sid: string; pid: number; cwd: string; text: string; body: string; file?: string }
  | { k: "user"; ts: number; text: string }
  | { k: "kept"; id: string; ts: number }
  | { k: "dismissed"; id: string; ts: number };
export type SubmitRec = Extract<JournalRec, { k: "submit" }>;

/** Enter (\r), Option+Enter (\x1b\r) and their kitty-protocol forms without Shift. */
export function isSubmitKey(data: string): boolean {
  return data === "\r" || data === "\x1b\r" || /^\x1b\[13(;[13](:\d)?)?u$/.test(data);
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** The part of a submitted line that must reach the model; "" = nothing to track (bare command, other command, bash). */
export function promptBody(text: string, modelCommands: ReadonlySet<string>): string {
  const t = String(text ?? "").trim();
  if (!t || t.startsWith("!")) return "";
  if (t.startsWith("/")) {
    const m = /^\/(\S+)\s*([\s\S]*)$/.exec(t);
    if (!m || !modelCommands.has(m[1].toLowerCase())) return "";
    const words = m[2].split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < words.length && words[i].length > 1 && words[i].startsWith("-")) i++;
    return words.slice(i).join(" ");
  }
  const bang = t.lastIndexOf("!");
  if (bang > 0) {
    const tail = t.slice(bang + 1).trim().split(/\s+/).filter(Boolean);
    const cmd = (tail[0] ?? "").replace(/^[/-]/, "").toLowerCase();
    if (tail.length && tail.length <= 9 && modelCommands.has(cmd)) return t.slice(0, bang).trim().replace(/\s+/g, " ");
  }
  return t.replace(/\s+/g, " ");
}

/** Submits whose body never showed up later: not in a later user message, not kept/dismissed, not in the box now. */
export function unresolved(recs: readonly JournalRec[], o: { box?: string } = {}): SubmitRec[] {
  const closed = new Set<string>();
  for (const r of recs) if (r.k === "kept" || r.k === "dismissed") closed.add(r.id);
  const users = recs.filter((r): r is Extract<JournalRec, { k: "user" }> => r.k === "user").map((u) => ({ ts: u.ts, text: norm(u.text) }));
  const box = norm(o.box ?? "");
  return recs.filter((r): r is SubmitRec => r.k === "submit").filter((s) => {
    const b = norm(s.body);
    if (!b || closed.has(s.id)) return false;
    if (box && box.includes(b)) return false;
    return !users.some((u) => u.ts >= s.ts && u.text.includes(b));
  });
}

export interface JournalDeps { dir: string; sid: () => string | undefined; pid: number; cwd: string; now: () => number; models: ReadonlySet<string> }

export function createJournal(d: JournalDeps) {
  let lastText = "", lastAt = -Infinity;
  const file = (): string | null => { const s = d.sid(); return s ? join(d.dir, `${s.replace(/[^\w.-]/g, "_")}.jsonl`) : null; };
  const append = (rec: JournalRec, f = file()): boolean => {
    if (!f) return false;
    try { mkdirSync(d.dir, { recursive: true, mode: 0o700 }); appendFileSync(f, JSON.stringify(rec) + "\n", { mode: 0o600 }); return true; }
    catch { return false; }
  };
  const scan = (o: { sinceMs: number }): JournalRec[] => {
    const out: JournalRec[] = [];
    if (!existsSync(d.dir)) return out;
    const cutoff = d.now() - o.sinceMs;
    for (const n of readdirSync(d.dir).filter((x) => x.endsWith(".jsonl"))) {
      const f = join(d.dir, n);
      try { if (statSync(f).mtimeMs < cutoff) continue; } catch { continue; }
      let raw = "";
      try { raw = readFileSync(f, "utf8"); } catch { continue; }
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try { const r = JSON.parse(line) as JournalRec; if (r.k === "submit") r.file = f; out.push(r); } catch { /* torn line */ }
      }
    }
    return out.sort((a, b) => a.ts - b.ts);
  };
  return {
    /** Durable first: returns the record id, or null when untracked or a duplicate of the same text within 1 s. */
    submit(text: string): string | null {
      const t = String(text ?? "");
      const body = promptBody(t, d.models);
      if (!body) return null;
      const now = d.now();
      if (t.trim() === lastText && now - lastAt < 1000) return null;
      lastText = t.trim(); lastAt = now;
      const id = randomUUID();
      return append({ k: "submit", id, ts: now, sid: d.sid() ?? "?", pid: d.pid, cwd: d.cwd, text: t, body }) ? id : null;
    },
    user(text: string): void { if (String(text ?? "").trim()) append({ k: "user", ts: d.now(), text: String(text) }); },
    kept(r: SubmitRec): void { append({ k: "kept", id: r.id, ts: d.now() }, r.file ?? file()); },
    dismiss(r: SubmitRec): void { append({ k: "dismissed", id: r.id, ts: d.now() }, r.file ?? file()); },
    scan,
    /** Lost prompts in this cwd: own session (own=true) or sessions whose process is gone. */
    lost(o: { sinceMs: number; alive: (pid: number) => boolean; own?: boolean; minAgeMs?: number; box?: string }): SubmitRec[] {
      const recs = scan({ sinceMs: o.sinceMs });
      const me = d.sid();
      const now = d.now();
      const mine = (s: SubmitRec) => s.sid === me || s.pid === d.pid;   // a fresh session is renamed after start: same pid = same session
      return unresolved(recs, { box: o.box }).filter((s) => s.cwd === d.cwd && now - s.ts >= (o.minAgeMs ?? 0) && now - s.ts <= o.sinceMs
        && (o.own ? mine(s) : !mine(s) && !o.alive(s.pid)));
    },
  };
}
