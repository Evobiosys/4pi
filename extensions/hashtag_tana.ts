// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Lines of a user message that carry a #hashtag → written to Tana (design: a hashtag in a message is mirrored to Tana).
const TAG = /(?:^|\s)#(?!(?:one)\b)[A-Za-z][\w/-]*/;   // #one drives SesPrio, not Tana; "# Heading", "#123", "url#frag" never match

export function hashtagLines(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) { fenced = !fenced; continue; }
    if (!fenced && TAG.test(line)) out.push(line);
  }
  return out;
}

export const toTanaPaste = (lines: string[]): string =>
  "%%tana%%\n" + lines.map(l => `- ${/#ai-formulated\b/.test(l) ? l : `${l} #ai-formulated`}`).join("\n");
