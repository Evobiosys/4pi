// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Companion import shared by /merge com (merge-extension.ts) and the self-handover COMPANION_FROM line (handover-extension.ts):
 * the roadmap rows + SesPrio+ items + current step + stash of a predecessor session come over, tagged with its id.
 * Pure part: importCompanionText (tested in companion_import_test.ts). File part: importCompanionFiles.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { splitSections, addRows, readTail, linesToStash, companionPath, companionPathOf, parseKids, kidsToString, kidsToLines, isKidLine, stampNow, type Kid } from "./roadmap_blocks.ts";

export const sessionKey = (id: string): string => /^pi\d{6}/.test(id) ? id : (id || "session").split("-")[0].slice(0, 8);
export const provId = (id: string): string => /^pi\d{6}/.test(id) ? id : `pi${id.slice(0, 8)}`;   // "pidateuuid": the footer id
const isTop = (l: string) => /^-{3,}TOP\b/i.test(l.trim());
const isBot = (l: string) => /^-{3,}BOTTOM\b/i.test(l.trim());
export const ROW = /^- \[([ xXkK])\]\s?(.*)$/;

/** Prefix the context of a roadmap row text ("ctx, sub: step - "verbatim" @stamp") with the provenance id. */
export function prefixRow(text: string, pid: string): string {
  const quote = text.indexOf(' - "');
  const head = quote >= 0 ? text.slice(0, quote) : text.replace(/ @\d{4}-\d{2}-\d{2}.*$/, "");
  return /(, |: )/.test(head) ? `${pid} ${text}` : `${pid}: ${text}`;
}

/** Rows of B's roadmap (open + archive, not trash) and its SesPrio+ items: the `- [m] text` line plus its indented kid lines. */
export function readRoadmapRows(raw: string): { line: string; kids: string[] }[] {
  const { rest, tail } = splitSections(raw.split("\n")), out: { line: string; kids: string[] }[] = [];
  const top = rest.findIndex(isTop), bot = rest.findIndex(isBot);
  let trash = false;
  let last: { line: string; kids: string[] } | undefined;
  for (const l of rest.slice(top >= 0 ? top + 1 : 0, bot > top ? bot : rest.length)) {
    if (/^#\s*trash\s*$/i.test(l.trim())) trash = true;
    if (!trash && ROW.test(l.trim())) out.push(last = { line: l.trim(), kids: [] });
    else if (last && isKidLine(l)) last.kids.push(l);
    else if (l.trim() && !/^\s/.test(l)) last = undefined;
  }
  for (const l of tail.plus) { const m = ROW.exec(l.trim()); if (m && m[1] !== "x" && m[1] !== "X") out.push({ line: `- [ ] ${m[2]}`, kids: [] }); }   // active items come over as open rows; ticked ones stay behind
  return out;
}

const KID_MARK: Record<string, Kid["mark"]> = { " ": "", x: "☑", k: "☒" };

/** The merged rows of session `pid` as ONE parent row `- [ ] <pid>: merged @stamp` (context + step: the outliner shows "pi000001p: merged 2h ago") with the rows as kids (outliner); kids keep their
 *  mark (☑ done, ☒ [k], none open). A parent from an earlier merge is reused: only kids with new text are added to it. */
export function outlineMerged(cur: string, pid: string, stamp: string, rows: { mark: string; text: string; kids?: string[] }[]): { text: string; added: number } {
  const lines = cur.split("\n"), head = new RegExp(`^- \\[[ xXkK]\\] ${pid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: merged @`);
  const at = lines.findIndex(l => head.test(l));
  let end = at + 1;
  while (at >= 0 && end < lines.length && /^\s+\S/.test(lines[end])) end++;
  const kidOf = (l: string) => parseKids(l.replace(/^ {2}/, ""))[0];
  const have = new Map<string, number>();   // text -> line index of the depth-0 kid
  for (let i = at + 1; at >= 0 && i < end; i++) if (/^ {2}- /.test(lines[i])) have.set(kidOf(lines[i]).t, i);
  const rank = (m: string) => m === "☑" ? 2 : m === "☒" ? 1 : 0;
  let changed = false;
  for (const r of rows) {   // B finished a row that is still open here: carry the mark over (never downgrade)
    const i = have.get(r.text), mark = KID_MARK[r.mark] ?? "";
    if (i !== undefined && rank(mark) > rank(kidOf(lines[i]).mark)) { lines[i] = kidsToLines(kidsToString([{ d: 0, mark, t: r.text }]))[0]; changed = true; }
  }
  const nested = (t: string) => { const m = /^(pi\d{6}[0-9a-z_]*)[ :]/.exec(t); return !!m && new RegExp(`^- \\[[ xXkK]\\] ${m[1]}: merged @`, "m").test(cur); };   // B's own copy of a session already merged here
  const fresh = rows.filter(r => !have.has(r.text) && !nested(r.text) && !cur.includes(prefixRow(r.text, pid)));   // a flat row of an earlier merge counts as present
  if (!fresh.length) return { text: changed ? lines.join("\n") : cur, added: 0 };
  const kids = kidsToLines(kidsToString(fresh.flatMap(r => [
    { d: 0, mark: KID_MARK[r.mark] ?? "", t: r.text },
    ...parseKids((r.kids ?? []).map(l => l.replace(/^ {2}/, "")).join("\n")).map(k => ({ ...k, d: k.d + 1 })),   // B's own sub-rows, one level deeper
  ])));
  if (at < 0) return { text: addRows(cur, [`- [ ] ${pid}: merged @${stamp}`, ...kids]), added: fresh.length };
  lines.splice(end, 0, ...kids);
  return { text: lines.join("\n"), added: fresh.length };
}

/** Import the roadmap part of one companion file into another: B's current step first, then its rows (outliner parent `<pid>: merged`). */
export function importCompanionText(srcRaw: string, dstRaw: string, stamp: string, pid: string, legacy = { context: "", sub: "", step: "" }): { dstRaw: string; nRoad: number; nStash: number; stash: string[] } {
  const rows = readRoadmapRows(srcRaw);
  let t = readTail(srcRaw);
  if (!t.context && !t.sub && !t.step) t = { ...t, ...legacy };   // the pre-unification sesprio_/curstep_ files while B was never reopened
  if (t.step) rows.unshift({ line: `- [ ] ${[t.context, t.sub].filter(Boolean).join(", ")}${t.context || t.sub ? ": " : ""}${t.step}`, kids: [] });
  const fresh = rows.map(r => { const m = ROW.exec(r.line)!; return { mark: m[1] === "X" ? "x" : m[1].toLowerCase(), text: m[2], kids: r.kids }; });
  const out = outlineMerged(dstRaw, pid, stamp, fresh);
  const stash = linesToStash(t.stash).filter(s => !s.startsWith("[x] ")).map(s => `[${pid}] ${s.replace(/^\[k\] /, "")}`);   // [x] traces stay behind
  return { dstRaw: out.text, nRoad: out.added, nStash: stash.length, stash };
}

/** File part: predecessor `srcId` (roadmaps under `srcCwd`) into `dstFile`. Returns the roadmap rows added and the stash items (prefixed, for the stash:import event).
 *  `legacyStashFile`: the old stash-<id>.json used when the roadmap holds no stash section. */
export async function importCompanionFiles(srcId: string, srcCwd: string, dstFile: string, legacyStashFile?: string): Promise<{ nRoad: number; stash: string[] }> {
  const pid = provId(srcId), rd = join(srcCwd, "roadmaps");
  const src = await readFile(companionPathOf(rd, sessionKey(srcId)), "utf8").catch(() => "");
  const head = (await readFile(join(rd, `sesprio_${sessionKey(srcId)}.md`), "utf8").catch(() => "")).split("\n");
  const legacy = { context: head[0]?.trim() ?? "", sub: head[1]?.trim() ?? "", step: ((await readFile(join(rd, `curstep_${sessionKey(srcId)}.txt`), "utf8").catch(() => "")).split("\n")[0] ?? "").trim() };
  const cur = await readFile(dstFile, "utf8").catch(() => "");
  const r = importCompanionText(src, cur, stampNow(), pid, legacy);
  if (r.dstRaw !== cur) { await mkdir(dirname(dstFile), { recursive: true }); await writeFile(dstFile, r.dstRaw, "utf8"); }
  let stash = r.stash;
  if (!stash.length && legacyStashFile) {
    try { const arr = JSON.parse(await readFile(legacyStashFile, "utf8")); if (Array.isArray(arr)) stash = arr.filter((s: unknown): s is string => typeof s === "string" && !s.startsWith("[x] ")).map(s => `[${pid}] ${s.replace(/^\[k\] /, "")}`); } catch { /* no legacy stash */ }
  }
  return { nRoad: r.nRoad, stash };
}

export const companionPathFor = (cwd: string, id: string): string => companionPath(join(cwd, "roadmaps"), sessionKey(id));
