// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** `#aigen` marks a roadmap row the AI created (grey in SesPrio); rows you wrote carry no tag. `#llm` = legacy spelling, still read. */
export const aigenPrefix = (i: { loose?: boolean; llm?: boolean }): string => `${i.llm ? "#aigen " : ""}${i.loose ? "#loose " : ""}`;

export function takeAigenTags(text: string): { text: string; loose: boolean; llm: boolean } {
  let loose = false, llm = false;
  for (let k = 0; k < 2; k++) {
    const l = /^#loose\s+/i.exec(text); if (l) { loose = true; text = text.slice(l[0].length); }
    const a = /^#(?:aigen|llm)\s+/i.exec(text); if (a) { llm = true; text = text.slice(a[0].length); }
  }
  return { text, loose, llm };
}

/** ⌥g: flip a row between "the agent's" (grey: #loose #aigen) and "mine" (white, no tag). */
export const toggleAigen = (i: { loose?: boolean; llm?: boolean }): { llm: true | undefined; loose: true | undefined } =>
  i.llm ? { llm: undefined, loose: undefined } : { llm: true, loose: true };

/** Open-row order: pinned, then yours, then agent-made (#aigen) rows (never on top unless pinned), #omega rows last — each group keeps its own order. */
export function rankOpen<T extends { llm?: boolean }>(rows: T[], isPin: (r: T) => boolean, isOmega: (r: T) => boolean): T[] {
  const rank = (r: T) => isPin(r) ? 0 : isOmega(r) ? 3 : r.llm ? 2 : 1;
  return rows.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map(x => x.r);
}
