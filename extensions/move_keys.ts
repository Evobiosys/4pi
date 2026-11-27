// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// move_keys.ts — one "move the selected row up/down" chord for every outliner-ish list in pi
// (model picker, roadmap/SesPrio outliner, stash picker). Tana-style ⌘⇧↑/↓ where the terminal
// forwards ⌘ (Kitty / Ghostty / iTerm2 with CSI-u), ⌥⇧↑/↓ everywhere else.
//
// Encodings accepted:
//   super+shift+up/down   CSI 1;10 A/B  — ⌘⇧ in CSI-u terminals; ALSO what Apple Terminal sends for
//                          ⌥⇧ when Option-as-Meta sets the meta bit (modifier 9 = shift+meta)
//   alt+shift+up/down     CSI 1;4 A/B   — ⌥⇧ in CSI-u / modifyOtherKeys terminals
//   ESC + CSI 1;2 A/B     Apple Terminal Option-as-Meta: ESC prefix on the plain shift-arrow
//
// Zero model tokens — key decoding only, nothing is injected into any prompt.

import { matchesKey } from "@earendil-works/pi-tui";

/** -1 = move up, 1 = move down, 0 = not a move chord. */
export function moveKeyDir(data: string): -1 | 1 | 0 {
  if (matchesKey(data, "super+shift+up") || matchesKey(data, "alt+shift+up") || data === "\x1b\x1b[1;2A") return -1;
  if (matchesKey(data, "super+shift+down") || matchesKey(data, "alt+shift+down") || data === "\x1b\x1b[1;2B") return 1;
  return 0;
}

/** Hint fragment for help lines. */
export const MOVE_KEYS_HINT = "⌥⇧↑↓ (⌘⇧↑↓ in Kitty/Ghostty) move";
