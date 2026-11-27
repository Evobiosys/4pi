// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Pure helpers for focus.ts: bare domains in assistant prose, and bare file names worth registering as clickable files.

const TLDS = "org|com|net|io|app|one|eu|at|de|ch|dev|ai|info|me|co";
const DOMAIN_KEY = new RegExp(`^(?:[a-z0-9-]+\\.)+(?:${TLDS})$`, "i");
const DOMAIN_IN_TEXT = new RegExp(`(?<![\\w@./:-])((?:[a-z0-9-]+\\.)+(?:${TLDS}))(?![\\w@-]|\\.\\w|:)`, "gi");
const PROSE_EXTENSIONS = "txt|md|json|jsonl|ts|tsx|js|mjs|py|sh|html|css|csv|yaml|yml|toml|pdf|png";
const PROSE_FILE = new RegExp(`(?<![\\w./@+-])([\\w][\\w+-]*(?:\\.[\\w+-]+)*\\.(?:${PROSE_EXTENSIONS}))(?![\\w-]|\\.\\w)`, "gi");

/** True for `evobiosys.org`-style names: they look like files to the extension matcher but are web hosts. */
export const isDomainName = (name: string): boolean => DOMAIN_KEY.test(name);

/** Replaces every bare domain in `text` with `paint(domain)`. */
export function linkDomains(text: string, paint: (domain: string) => string): string {
  return text.replace(DOMAIN_IN_TEXT, (_m, domain: string) => paint(domain));
}

/** Bare file names (known extension) mentioned in prose outside code spans, in order, without duplicates. */
export function proseFileNames(text: string): string[] {
  const stripped = text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " ");
  const names = [...stripped.matchAll(PROSE_FILE)].map((m) => m[1]).filter((n) => !isDomainName(n));
  return [...new Set(names)];
}

/** Escapes '@' so marked's email autolink cannot pull the tail of a preceding SGR sequence ("…;67m") into a mailto link and strand the rest ("67m" leak). */
export const shieldAt = (text: string): string => text.replace(/@/g, "\\@");
