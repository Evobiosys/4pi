// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Pure id matching for /merge (merge-extension.ts resolveTarget). No I/O.

/** The session id a session file stands for: "<iso-timestamp>_<id>" -> id; a bare "<id>.draft" -> id. */
export function idFromFile(file: string): string {
  const b = file.replace(/^.*\//, "").replace(/\.(jsonl|draft)$/, "");
  // "<iso-timestamp>_<id>": split only behind a timestamp, so a bare time id (pi000000_0809.draft) keeps its underscore.
  return b.replace(/^\d{4}-\d{2}-\d{2}T[^_]*_/, "");
}

/**
 * The ids an argument may mean, most literal first. The footer shows uuid sessions as "pi<8hex>"
 * (prefix stripped); time ids keep their "pi" (pi000000cb: its 8 chars happen to be hex too,
 *  bug), so the literal argument always stays a candidate.
 */
export function idCandidates(arg: string): string[] {
  const a = arg.trim();
  const stripped = a.replace(/^pi(?=[0-9a-fA-F]{8})/i, "");
  return stripped === a ? [a] : [a, stripped];
}

/** exact match before prefix match; among equals the newest file wins. */
export function pickSession(files: string[], arg: string, mtimeOf: (f: string) => number): string | undefined {
  const cands = idCandidates(arg);
  let best: { path: string; exact: boolean; mtime: number } | undefined;
  for (const f of files) {
    const id = idFromFile(f);
    const exact = cands.includes(id);
    const prefix = !exact && cands.some((c) => id.startsWith(c));
    if (!exact && !prefix) continue;
    const mtime = mtimeOf(f);
    if (!best || (exact && !best.exact) || (exact === best.exact && mtime > best.mtime)) best = { path: f, exact, mtime };
  }
  return best?.path;
}

const ID_TOKEN = /^(?:pi\d{6}[0-9a-z_]*|[0-9a-f-]{8,})$/i;

const COMPANION_TOKEN = /^(?:companion|com)$/i;

/** "/merge" arguments: leading id tokens of the first line and of every following "/merge" line; the rest is the draft.
 *  A `companion` / `com` token before, between or after the ids sets companionOnly (import roadmap + SesPrio+ + stash, no compaction). */
export function parseMergeArgs(text: string): { ids: string[]; draft: string; companionOnly: boolean } {
  const ids: string[] = [], draft: string[] = [];
  let companionOnly = false;
  text.trim().split("\n").forEach((line, i) => {
    let rest = line.trim();
    if (i > 0) {
      const m = /^\/merge\s+(.*)$/.exec(rest);
      if (!m) { draft.push(line); return; }
      rest = m[1];
    }
    for (let first = true; ; ) {
      const m = /^(\S+)\s*([\s\S]*)$/.exec(rest);
      if (!m) break;
      if (COMPANION_TOKEN.test(m[1])) { companionOnly = true; rest = m[2]; continue; }
      if (!(first || ID_TOKEN.test(m[1]))) break;
      ids.push(m[1]);
      rest = m[2];
      first = false;
    }
    if (rest) draft.push(rest);
  });
  return { ids, draft: draft.join("\n").trim(), companionOnly };
}

const INLINE_MERGE = /(^|\s)\/merge\s+(?:(companion|com)\s+)?(pi\d{6}[0-9a-z_]*|[0-9a-f-]{8,})/gi;

/** Replaces each "/merge [com|companion] <id>" token anywhere in `text` by `resolve(id, companionOnly)`, in order (sequential: each merge writes files). */
export async function replaceInlineMerges(text: string, resolve: (id: string, companionOnly: boolean) => Promise<string>): Promise<{ text: string; ids: string[] }> {
  const hits = [...text.matchAll(INLINE_MERGE)];
  let out = "", at = 0;
  for (const m of hits) {
    out += text.slice(at, m.index) + m[1] + (await resolve(m[3], !!m[2]));
    at = m.index! + m[0].length;
  }
  return { text: out + text.slice(at), ids: hits.map((m) => m[3]) };
}
