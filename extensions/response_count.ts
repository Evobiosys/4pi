// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// How many responses are still to read below the viewport. A response = one turn: from a user prompt's
// row to the next prompt's row (the last one runs to the end of the content). The turn the viewport bottom
// sits inside counts half, every turn starting at or below the bottom counts full.
export function remainingResponses(promptRows: number[], contentHeight: number, scrollTop: number, viewportHeight: number): number {
  if (viewportHeight <= 0 || promptRows.length === 0) return 0;
  const bottom = scrollTop + viewportHeight;
  let n = 0;
  for (let i = 0; i < promptRows.length; i++) {
    const start = promptRows[i];
    const end = i + 1 < promptRows.length ? promptRows[i + 1] : contentHeight;
    if (start >= bottom) n += 1;
    else if (end > bottom) n += 0.5;
  }
  return n;
}

// The count as one glyph per scrollbar cell, top-down: digits of the whole part, then ½ for a half.
export function countGlyphs(n: number): string[] {
  if (!(n > 0)) return [];
  const whole = Math.floor(n);
  const out = whole > 0 ? String(whole).split("") : [];
  if (n - whole >= 0.5) out.push("½");
  return out;
}
