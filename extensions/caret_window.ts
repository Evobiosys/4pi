// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** The part of an edit buffer that fits `room` columns while keeping the caret in view (shared by SesPrio+ rows, the 1Prio line and suggestion edits). */
export function caretWindow(buf: string, cur: number, room: number): { start: number; win: string; k: number } {
  const c = Math.max(0, Math.min(cur, buf.length));
  const start = buf.length + 1 <= room ? 0 : Math.min(Math.max(0, c - room + 1), buf.length + 1 - room);
  return { start, win: (buf + " ").slice(start, start + room), k: c - start };
}
