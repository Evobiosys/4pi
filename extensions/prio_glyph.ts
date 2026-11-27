// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** The one-character toggle next to the 1Prio / SesPrio label: × (declared 1Prio session, nothing yet) · · (archive holds items) · + (active items, or the window is open so it can close). Blank on SesPrio when empty. */
export function prioGlyph(s: { declared: boolean; active: boolean; archived: boolean; open: boolean }): "×" | "·" | "+" | " " {
  if (s.active || s.open) return "+";
  if (s.archived) return "·";
  return s.declared ? "×" : " ";
}
