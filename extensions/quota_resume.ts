// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Pure logic for quota-resume-extension: read the reset time out of pi-claude-bridge's quota error, compute when to
// auto-continue (reset + 1 min), and decide what to send. No pi imports, so it tests without a TUI.

export const OFFSET_MS = 60_000;

/** pi-claude-bridge words the failure "Claude quota exceeded — rate limit (five_hour) — resets 2:00:00 PM: …". */
export function parseResetClock(msg: string): { h: number; m: number; s: number } | undefined {
  if (!/quota exceeded/i.test(msg)) return undefined;
  const t = /resets\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp])?\.?[Mm]?\.?/.exec(msg);
  if (!t) return undefined;
  let h = Number(t[1]);
  const m = Number(t[2]), s = Number(t[3] ?? 0);
  if (t[4]) { h %= 12; if (/p/i.test(t[4])) h += 12; }
  if (h > 23 || m > 59 || s > 59) return undefined;
  return { h, m, s };
}

/** Epoch ms of the next reset clock time (today, else tomorrow) plus the 1-minute offset. */
export function fireAtFor(now: Date, clock: { h: number; m: number; s: number }): number {
  const c = new Date(now);
  c.setHours(clock.h, clock.m, clock.s, 0);
  let at = c.getTime() + OFFSET_MS;
  if (at <= now.getTime()) { c.setDate(c.getDate() + 1); at = c.getTime() + OFFSET_MS; }
  return at;
}

/** Whatever sits in the input box goes out; an empty box means plain "continue". */
export function payload(editorText: string): string {
  return editorText.trim() ? editorText : "continue";
}

export function clockLabel(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function inLabel(at: number, now: number): string {
  const min = Math.max(0, Math.ceil((at - now) / 60_000));
  return min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
}
