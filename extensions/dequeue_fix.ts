// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Terminal.app (Option as Meta) sends Option+Up as ESC + Up; pi's stdin buffer splits it, so pi sees a lone Esc first:
// that aborts the run and dumps the queue into the box, then Up walks the history. Hold a lone ESC briefly while messages are queued.
export const HOLD_MS = 35;
export type Verdict = "pass" | "hold" | "dequeue" | "release_then_pass";
export const isPlainUp = (d: string): boolean => d === "\x1b[A" || d === "\x1bOA";
export function decideDequeue(holding: boolean, i: { d: string; running: boolean; queued: boolean; overlay: boolean }): Verdict {
  if (!holding) return i.d === "\x1b" && i.running && i.queued && !i.overlay ? "hold" : "pass";
  return isPlainUp(i.d) ? "dequeue" : "release_then_pass";
}
