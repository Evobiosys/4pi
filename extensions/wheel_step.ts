// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** Touchpads fire dozens of wheel events per swipe: turn them into at most one line per `minMs`, in the wheel's direction. */
export function wheelStep(delta: number, now: number, lastAt: number, minMs: number): { lines: number; at: number } {
  if (!delta || now - lastAt < minMs) return { lines: 0, at: lastAt };
  return { lines: delta < 0 ? -1 : 1, at: now };
}
