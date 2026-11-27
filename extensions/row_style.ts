// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Pure text styling for the Outliner rows (theonething-extension.ts): stamp colour + strikethrough. No I/O.

const STAMP = /@\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?::\d{2})?)?/g;

/** `text` with every "@YYYY-MM-DD[ HH:MM[:SS]]" stamp painted by `stamp`, the rest by `base`. */
export function paintStamps(text: string, base: (s: string) => string, stamp: (s: string) => string): string {
  let out = "", at = 0;
  for (const m of text.matchAll(STAMP)) {
    if (m.index! > at) out += base(text.slice(at, m.index));
    out += stamp(m[0]);
    at = m.index! + m[0].length;
  }
  return at < text.length ? out + base(text.slice(at)) : out;
}

/** Strikethrough (Kitty ignores SGR 9: the ✓/☑/☒ lead glyph still carries the state). */
export const strike = (s: string): string => `\x1b[9m${s}\x1b[29m`;
