// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// Algorithmic fallback session name for the /resume list when SesPrio has no "context, sub: step":
//   "<first user prompt, 60 chars> · <sid>"  (no prompt yet: "<folder> · <sid>"). Zero model tokens.
// A name counts as empty when nothing but spinner/flag glyphs, "[x]" and punctuation is left.

const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join(" ") : "";

export const isEmptyName = (n: string | undefined | null): boolean =>
  !String(n ?? "").replace(/\[x\]|[◐◑❓❗❕⏳⏰🕰️?!:,\s️]/g, "").trim();

export const firstPrompt = (entries: any[], max = 60): string => {
  for (const e of entries) {
    const m = e?.message;
    if (e?.type !== "message" || m?.role !== "user") continue;
    const t = textOf(m.content).replace(/\s+/g, " ").trim();
    if (t) return t.length > max ? t.slice(0, max - 1) + "…" : t;
  }
  return "";
};

export const fallbackName = (entries: any[], sid: string, folder: string): string =>
  `${firstPrompt(entries) || folder || "session"} · ${sid}`.trim();
