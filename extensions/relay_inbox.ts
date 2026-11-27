// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// File inbox between pi sessions: a sender drops <dir>/<target>.<ts>-<rand>.json, the target session takes it. Delivered files move to <dir>/delivered/, never deleted.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export type Relayed = { text: string; from: string; role?: "sub" };
// a note sent by a sub-session to its parent says "SubSession", every other note "supersession".
export const senderLabel = (m: Relayed): string => `${m.role === "sub" ? "SubSession" : "supersession"} ${m.from}`;
const asRelayed = (j: { text?: unknown; from?: unknown; role?: unknown }): Relayed =>
  ({ text: String(j.text ?? ""), from: String(j.from ?? "unknown"), ...(j.role === "sub" ? { role: "sub" as const } : {}) });
export const defaultInbox = (): string => process.env.RELAY_INBOX || join(homedir(), ".pi", "run", "inbox");
export const SETTLE_MS = 60_000;   // after a delivery, the box must stay empty this long so late notes batch up

export type DeliveryState = { pendingCount: number; draft: string; idle: boolean; now: number; emptySince: number | null; delivered: boolean };
export function decideDelivery(s: DeliveryState): { action: "wait" | "notify_draft" | "deliver" } {
  if (!s.pendingCount) return { action: "wait" };
  if (s.draft.trim()) return { action: "notify_draft" };
  if (!s.delivered) return { action: "deliver" };
  if (!s.idle || s.emptySince === null || s.now - s.emptySince < SETTLE_MS) return { action: "wait" };
  return { action: "deliver" };
}
export const validId = (id: string): boolean => /^[A-Za-z0-9_][A-Za-z0-9_-]{0,39}$/.test(id);

let seq = 0;   // keeps order for notes enqueued within the same millisecond
export function enqueue(dir: string, target: string, text: string, from: string, role?: "sub"): string {
  if (!validId(target)) throw new Error(`invalid session id: ${target}`);
  mkdirSync(dir, { recursive: true });
  const name = `${target}.${Date.now().toString().padStart(14, "0")}-${String(seq++ % 1000).padStart(3, "0")}${randomBytes(3).toString("hex")}.json`;
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(role ? { text, from, role } : { text, from }));
  renameSync(tmp, join(dir, name));   // atomic: the receiver never sees a half-written file
  return join(dir, name);
}

export function pending(dir: string, target: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.startsWith(`${target}.`) && f.endsWith(".json")).sort();
}

// Takes every pending note (marked delivered) and returns the file names so an unconfirmed send can be requeued.
export function takeBatch(dir: string, target: string): { msgs: Relayed[]; files: string[] } {
  const names = pending(dir, target);
  if (!names.length) return { msgs: [], files: [] };
  const done = join(dir, "delivered");
  mkdirSync(done, { recursive: true });
  const msgs: Relayed[] = [];
  const files: string[] = [];
  for (const f of names) {
    try {
      const j = JSON.parse(readFileSync(join(dir, f), "utf8"));
      renameSync(join(dir, f), join(done, f));
      msgs.push(asRelayed(j));
      files.push(f);
    } catch { /* unreadable or taken by a parallel reader: skip */ }
  }
  return { msgs, files };
}
export const takeAll = (dir: string, target: string): Relayed[] => takeBatch(dir, target).msgs;

// Moves delivered files back to pending (send never confirmed). Returns how many moved.
export function requeue(dir: string, files: string[]): number {
  let n = 0;
  for (const f of files) {
    const src = join(dir, "delivered", f);
    if (!existsSync(src)) continue;
    try { renameSync(src, join(dir, f)); n++; } catch { /* leave it delivered */ }
  }
  return n;
}

export const draftFor = (msgs: Relayed[]): string => msgs.map((m) => `[relayed from ${m.from}] ${m.text}`).join("\n\n");

// ---- steer mode: relayed notes wait as a pending item above the editor; the user pulls them into the box ----
export type RelayMode = "box" | "steer";
export const relayModeFrom = (env: NodeJS.ProcessEnv): RelayMode => (env.PI_RELAY_MODE === "steer" ? "steer" : "box");
export const RELAY_MODE: RelayMode = relayModeFrom(process.env);   // default "box": text lands in the input box; PI_RELAY_MODE=steer lets a running agent take it as steering
export const usesBox = (m: RelayMode): boolean => m === "box";
export const PULL_KEY = "alt+up";               // pi's app.message.dequeue default: shared when the native queue is empty
export const PULL_KEY_FALLBACK = "alt+shift+up"; // always pulls the relayed batch, even while the native queue holds items

// Display label: macOS shows modifier glyphs (Option = ⌥, Shift = ⇧, arrows), other platforms keep the pi key name.
export function keyLabel(key: string, platform: string = process.platform): string {
  if (platform !== "darwin") return key;
  const arrows: Record<string, string> = { up: "↑", down: "↓", left: "←", right: "→" };
  return key.split("+").map((p) => (p === "alt" ? "⌥" : p === "shift" ? "⇧" : p === "ctrl" ? "⌃" : p === "cmd" ? "⌘" : arrows[p] ?? p)).join("");
}

// Raw-input match for the pull keys. Terminal.app sends Option+Arrow as ESC-prefixed sequences that differ per profile, so accept the known shapes.
export function isPullInput(d: string, fallback: boolean, matches: (d: string, k: string) => boolean): boolean {
  if (fallback) {
    return matches(d, PULL_KEY_FALLBACK) || matches(d, "shift+alt+up") || d === "\x1b[1;4A" || d === "\x1b\x1b[1;2A" || d === "\x1b[1;10A";
  }
  return matches(d, PULL_KEY);
}

// Terminal.app with "Use Option as Meta key" sends ⌥↑ as ESC ESC [A; pi's stdin buffer splits that into a lone ESC and a plain Up,
// so isPullInput never sees it. An arrow arriving within META_PAIR_MS after a lone ESC is the split ⌥-chord.
export const META_PAIR_MS = 30;
export function metaPairPull(escAt: number | null, now: number, d: string): "pull" | "fallback" | null {
  if (escAt === null || now - escAt > META_PAIR_MS) return null;
  if (d === "\x1b[A" || d === "\x1bOA") return "pull";
  if (d === "\x1b[1;2A") return "fallback";
  return null;
}

// Auto-steer: while the agent runs, pending notes go in as ONE steer message (same additive wrapper as typed steering); idle sessions keep them pending.
export const shouldAutoSteer = (pendingCount: number, idle: boolean, handoverWaiting: boolean, overlay: boolean): boolean =>
  pendingCount > 0 && !idle && !handoverWaiting && !overlay;
export function steerText(msgs: Relayed[]): string {
  return msgs.map((m) => `relayed from ${senderLabel(m)}:\n${m.text}`).join("\n\n");
}

export function peek(dir: string, target: string): Relayed[] {
  const out: Relayed[] = [];
  for (const f of pending(dir, target)) {
    try { const j = JSON.parse(readFileSync(join(dir, f), "utf8")); out.push(asRelayed(j)); } catch { /* skip unreadable */ }
  }
  return out;
}

export function pendingLabel(msgs: Relayed[], key: string): string {
  if (!msgs.length) return "";
  const subs = msgs.every((m) => m.role === "sub");
  const senders = [...new Set(msgs.map((m) => m.from))].join(", ");
  const first = msgs[0].text.trim().split("\n")[0];
  const cut = first.length > 120 ? first.slice(0, 120) : first;
  const more = msgs.length > 1 ? `  (+${msgs.length - 1} more, ${key} to edit)` : msgs[0].text.trim().includes("\n") || first.length > 120 ? "…" + `  (${key} to edit)` : `  (${key} to edit)`;
  return `relayed from ${subs ? "SubSession" : "supersession"} ${senders}: ${cut}${more}`;
}

export type PullState = { pendingCount: number; draft: string; nativeQueued: boolean; overlay: boolean; handoverWaiting: boolean; fallbackKey: boolean };
export function decidePull(s: PullState): "pull" | "draft_present" | "pass" {
  if (!s.pendingCount || s.overlay) return "pass";
  if (!s.fallbackKey && (s.nativeQueued || s.handoverWaiting)) return "pass";   // let pi / the handover widget have alt+up
  return s.draft.trim() ? "draft_present" : "pull";
}
