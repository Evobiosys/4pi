// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// /merge — compact+ another session and bring its summary into this editor.
//
// /merge <id|name|path> [your draft]
//   - <id> may be the footer's "pi<8hex>" form (pi00000abf), a raw uuid prefix,
//     a full uuid, a session name, or a .jsonl path.
//   - anything after the id (on following lines) is treated as your draft and
//     preserved in the editor.
//
// What it does:
//   1. resolves the target session (B).
//   2. builds a compact+ summary over B's active branch (verbatim user prompts +
//      carried previous compaction summary + file ops + activity counts + last
//      assistant state) — deterministic, zero model tokens.
//   3. appends a compaction entry to B (firstKeptEntryId=null → B's context
//      collapses to the summary on reopen). Append-only; B's file not rewritten.
//   4. inserts the summary into THIS session's editor (appended to your draft).
//      Not submitted — you keep typing and submit when ready. The model sees the
//      summary as context only on your submit.
//
// /merge companion|com <id>  (or /merge <id> com): only the roadmap rows (as one outliner parent), SesPrio+ items and stash come over; B is not compacted, no summary.
//
// Mid-message: type `/merge <id>` as the FIRST line, your draft on the lines after.
// The draft is preserved (passed through args) and the summary is appended below it.
//
// Token cost: zero system-prompt tokens — a slash command is TUI/disk only. The
// compact+ summary is deterministic (no model call). The summary reaches the model
// only when you submit (your choice of context).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  SessionManager,
  getLatestCompactionEntry,
  type SessionEntry,
  type SessionInfo,
} from "@earendil-works/pi-coding-agent";
import { existsSync, statSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, dirname, basename, resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { importCompanionFiles, companionPathFor, provId } from "./companion_import.ts";
export { prefixRow, readRoadmapRows, outlineMerged } from "./companion_import.ts";   // moved to companion_import.ts; re-exported for the harness tests
import { idFromFile, pickSession, parseMergeArgs, replaceInlineMerges } from "./merge_resolve.ts";

// --- session resolution: id / prefix / name / path (strips the footer's "pi" prefix) ---

// idFromFile + pickSession live in merge_resolve.ts (pure, tested: merge_resolve_test.ts).

function listJsonl(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) walk(full, depth + 1);
        else if (name.endsWith(".jsonl") || name.endsWith(".draft")) out.push(full);
      } catch {
        /* skip */
      }
    }
  };
  walk(root, 0);
  return out;
}

async function resolveTarget(ctx: any, arg: string): Promise<string | undefined> {
  const a = arg.trim();
  if (!a) return undefined;
  // 1. existing file path (accept .jsonl or .draft)
  const p = isAbsolute(a) ? a : resolve(ctx.cwd, a);
  if (existsSync(p) && (p.endsWith(".jsonl") || p.endsWith(".draft"))) return p;
  // 2. id / prefix across all session dirs. Strip the footer's "pi" prefix
  //    (only when followed by 8 hex chars, so paths/names starting with "pi" are safe).
  //    Matches both .jsonl (a real, sent session) and .draft (a session started but
  //    not yet sent — pi writes <id>.draft with the unsent editor text).
  //    The literal argument stays a candidate: a time id such as pi000000cb has 8 hex chars after "pi" too.
  const curDir = ctx.sessionManager.getSessionDir();
  const root = curDir ? dirname(curDir) : join(homedir(), ".pi", "agent", "sessions");
  const best = pickSession(listJsonl(root), a, (f) => statSync(f).mtimeMs);
  if (best) return best;
  // 3. by name (fallback)
  try {
    const all = await SessionManager.listAll(root);
    const lower = a.toLowerCase();
    const byName =
      all.find((s: SessionInfo) => s.name && s.name.toLowerCase() === lower) ||
      all.find((s: SessionInfo) => s.name && s.name.toLowerCase().includes(lower));
    if (byName) return byName.path;
  } catch {
    /* ignore */
  }
  return undefined;
}

// --- compact+ summary (mirrors compact-extension.ts; + last assistant state) ---

function userText(msg: any): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  return "";
}

function trimPrompt(raw: string): string {
  let s = raw.replace(/```[\s\S]*?```/g, "[code omitted]");
  s = s
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (t.length > 180) return false;
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t)) return false;
      if (/^(DEBUG|INFO|WARN|ERROR|TRACE)\b/i.test(t)) return false;
      return true;
    })
    .join("\n");
  const MAX = 1200;
  if (s.length > MAX) {
    s = `${s.slice(0, Math.floor(MAX * 0.7))}\n[…] \n${s.slice(-Math.floor(MAX * 0.2))}`;
  }
  return s.trim();
}

function fileOps(branch: SessionEntry[]) {
  const read = new Set<string>();
  const edited = new Set<string>();
  const written = new Set<string>();
  let tools = 0, shell = 0, edits = 0, reads = 0;
  for (const e of branch) {
    if (e.type !== "message") continue;
    const m = (e as any).message;
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type !== "toolCall") continue;
      tools++;
      const name = b.name;
      const path: string | undefined = b.arguments?.path ?? b.arguments?.file_path;
      if (name === "bash") shell++;
      else if (name === "edit") edits++;
      else if (name === "read") reads++;
      if (!path) continue;
      if (name === "read") read.add(path);
      else if (name === "edit") edited.add(path);
      else if (name === "write") written.add(path);
    }
  }
  return {
    read: [...read].sort(),
    modified: [...new Set([...edited, ...written])].sort(),
    counts: { tools, shell, edits, reads },
  };
}

function lastAssistantText(branch: SessionEntry[]): string {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type !== "message") continue;
    const m = (e as any).message;
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    const t = m.content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("")
      .trim();
    if (t) return t;
  }
  return "";
}

function buildCompactPlusSummary(branch: SessionEntry[], previousSummary?: string): string {
  const prompts: string[] = [];
  for (const e of branch) {
    if (e.type !== "message") continue;
    const m = (e as any).message;
    if (m.role === "user" && !m.customType) {
      const t = trimPrompt(userText(m));
      if (t) prompts.push(t);
    }
  }
  const fo = fileOps(branch);
  const parts: string[] = [];
  parts.push("# Compact+ (verbatim user prompts) — merge compaction");
  if (previousSummary) parts.push(`## Carried summary\n${previousSummary.trim()}`);
  if (prompts.length) {
    parts.push("## User prompts (verbatim, lengthy quotes trimmed)");
    prompts.forEach((p, i) => parts.push(`### Prompt ${i + 1}\n${p}`));
  } else {
    parts.push("## User prompts (verbatim)\n(none in the summarized span)");
  }
  parts.push(
    "## Activity in summarized span",
    `- tool calls: ${fo.counts.tools} (shell ${fo.counts.shell}, edits ${fo.counts.edits}, reads ${fo.counts.reads})`,
  );
  if (fo.read.length) parts.push(`- files read: ${fo.read.join(", ")}`);
  if (fo.modified.length) parts.push(`- files modified: ${fo.modified.join(", ")}`);
  const last = lastAssistantText(branch);
  if (last) {
    const CAP = 1500;
    const t =
      last.length > CAP
        ? `${last.slice(0, Math.floor(CAP * 0.7))}\n[…]\n${last.slice(-Math.floor(CAP * 0.2))}`
        : last;
    parts.push(`## Last assistant state\n${t}`);
  }
  return parts.join("\n\n");
}

function roughTokens(branch: SessionEntry[]): number {
  let chars = 0;
  for (const e of branch) {
    if (e.type !== "message") continue;
    chars += JSON.stringify((e as any).message ?? "").length;
  }
  return Math.ceil(chars / 4);
}

// --- provenance import: roadmap + stash of the merged session (B) come along, tagged with B's id ---

async function headerCwd(targetPath: string, fallback: string): Promise<string> {
  try { const first = (await readFile(targetPath, "utf8")).split("\n", 1)[0]; return JSON.parse(first).cwd || fallback; } catch { return fallback; }
}

type Merged = { block: string; msg: string; level: "info" | "warning" | "error" };

/** Resolves + compacts one session B; returns the text block for the prompt (handoff sentence when B is unusable) and a notify line. */
async function mergeOne(pi: ExtensionAPI, ctx: any, target: string, opts: { companionOnly?: boolean } = {}): Promise<Merged> {
    const targetPath = await resolveTarget(ctx, target);
    if (!targetPath) {
      // Not found: instead of erroring, drop a prompt into the editor so the model
      // can figure it out (e.g. the id is a prefix that's ambiguous, a typo, or a
      // session that exists only as a draft the resolver missed). Preserves any draft.
      const handoff =
        `I tried to /merge session \`${target}\` but it wasn't found by the resolver. ` +
        `Figure out which session was meant (search ~/.pi/agent/sessions for the id, ` +
        `incl. .draft files for unlaunched sessions), read its log if it exists, and ` +
        `summarize what it was working on so we can continue or review it here.`;
      return { block: handoff, msg: `${target}: not found (handoff prompt)`, level: "warning" };
    }
    const curFile = ctx.sessionManager.getSessionFile();
    if (curFile && resolve(curFile) === resolve(targetPath)) {
      ctx.ui.notify("That's the current session — nothing to merge.", "warning");
      return { block: "", msg: `${target}: current session, nothing to merge`, level: "warning" };
    }

    // companion only: roadmap + SesPrio+ + stash come over; B is not compacted and no summary is built
    if (opts.companionOnly) {
      const bId = idFromFile(targetPath), pid = provId(bId);
      try {
        const bCwd = targetPath.endsWith(".jsonl") ? await headerCwd(targetPath, ctx.cwd) : ctx.cwd;
        const { nRoad, stash: stashed } = await importCompanionFiles(bId, bCwd, companionPathFor(ctx.cwd, ctx.sessionManager.getSessionId() ?? ""), join(dirname(targetPath), `stash-${bId}.json`));
        let nStash = 0;
        if (stashed.length) pi.events.emit("stash:import", { items: stashed, reply: (n: number) => { nStash = n; } });
        return { block: "", msg: `companion of ${pid}: ${nRoad} roadmap + ${nStash} stash item(s)`, level: "info" };
      } catch (e: any) { return { block: "", msg: `companion of ${pid}: import failed, ${e?.message || e}`, level: "error" }; }
    }

    // .draft target: the session was started but never sent a message (no .jsonl yet).
    // pi writes <id>.draft with the unsent editor text. Use that text as the summary.
    const isDraft = targetPath.endsWith(".draft");
    let summary: string;
    let short: string;
    if (isDraft) {
      let draftText = "";
      try { draftText = (await readFile(targetPath, "utf8")).trim(); } catch { /* empty */ }
      short = provId(idFromFile(targetPath));
      summary = draftText
        ? `# Session ${short} (unsent draft)\n\nThe session was started but never sent. The editor draft was:\n\n${draftText}`
        : `# Session ${short} (empty draft)\n\nThe session was started but its draft is empty.`;
    } else {
      // open B (persist=true → appendCompaction writes through to B's file)
      let sm: SessionManager;
      let active: SessionEntry[];
      let previousSummary: string | undefined;
      try {
        sm = SessionManager.open(targetPath);
        previousSummary = getLatestCompactionEntry(sm.getEntries())?.summary;
        active = sm.buildContextEntries();
      } catch (e: any) {
        // Unreadable: drop a handoff prompt instead of erroring out.
        const handoff =
          `I tried to /merge session \`${target}\` (${basename(targetPath)}) but couldn't read it: ${e?.message || e}. ` +
          `It may be locked or corrupt. Figure out what it was working on by other means ` +
          `(e.g. check the file, its session_info, recent sessions with similar ids) and continue.`;
        return { block: handoff, msg: `${target}: unreadable, ${e?.message || e} (handoff prompt)`, level: "warning" };
      }
      if (!active.length) {
        return { block: "", msg: `${target}: empty, nothing to merge`, level: "warning" };
      }
      short = provId(idFromFile(targetPath));
      summary = buildCompactPlusSummary(active, previousSummary);
      const tokensBefore = roughTokens(active);
      // append compaction to B. firstKeptEntryId=null → B's context = just the summary on reopen.
      try {
        sm.appendCompaction(summary, null, tokensBefore, { mergedAt: new Date().toISOString() }, true);
      } catch (e: any) {
        return { block: "", msg: `${target}: could not compact, ${e?.message || e}`, level: "error" };
      }
    }

    // roadmap + stash of B come along, every item tagged with B's id (roadmap: prefix of the context; stash: prefix of the draft)
    let imported = "";
    if (!isDraft) {
      try {
        const bId = idFromFile(targetPath), pid = provId(bId);
        const bCwd = await headerCwd(targetPath, ctx.cwd);
        const { nRoad, stash: stashed } = await importCompanionFiles(bId, bCwd, companionPathFor(ctx.cwd, ctx.sessionManager.getSessionId() ?? ""), join(dirname(targetPath), `stash-${bId}.json`));
        let nStash = 0;
        if (stashed.length) pi.events.emit("stash:import", { items: stashed, reply: (n: number) => { nStash = n; } });
        imported = ` Imported ${nRoad} roadmap + ${nStash} stash item(s), tagged ${pid}.`;
      } catch (e: any) { imported = ` (roadmap/stash import failed: ${e?.message || e})`; }
    }

    // The full path is in the header so the model can read the target's complete log if the summary is insufficient.
    return {
      block: `--- compact+ summary of session ${short} (${targetPath}) ---\n${summary}\n--- end summary ---`,
      msg: `${short}${isDraft ? " (unsent draft)" : ""}${imported}`,
      level: "info",
    };
}


function registerInlineMerge(pi: ExtensionAPI) {
  // /merge <id> anywhere in a submitted prompt: the token becomes the summary block before the model sees it.
  pi.on("input", async (event, ctx) => {
    if (event.source !== "interactive" || /^\s*\/merge\b/.test(event.text)) return { action: "continue" };   // a leading /merge is the command's job
    const { text, ids } = await replaceInlineMerges(event.text, async (id, companionOnly) => (await mergeOne(pi, ctx, id, { companionOnly })).block);
    if (!ids.length) return { action: "continue" };
    ctx.ui.notify(`Inline /merge: ${ids.join(", ")} replaced by summaries (companion-only ones by nothing)`, "info");
    return { action: "transform", text };
  });
}

export default function (pi: ExtensionAPI) {
  registerInlineMerge(pi);
  pi.registerCommand("merge", {
    description: "Compact+ another session and bring its summary into the editor. /merge <id|name|path> [draft]; /merge com <id> (or <id> com) = only its roadmap, SesPrio+ and stash",
    handler: async (argsRaw, ctx) => {
      const parsed = parseMergeArgs(argsRaw ?? "");
      let ids = parsed.ids;
      if (!ids.length) {
        if (ctx.mode !== "tui") {
          ctx.ui.notify("Usage: /merge <id|name|path> [your draft]", "warning");
          return;
        }
        // no-arg: pick from recent sessions
        const curDir = ctx.sessionManager.getSessionDir();
        const root = curDir ? dirname(curDir) : join(homedir(), ".pi", "agent", "sessions");
        let recent: SessionInfo[] = [];
        try {
          recent = (await SessionManager.listAll(root))
            .sort((a, b) => b.modified.getTime() - a.modified.getTime())
            .slice(0, 20);
        } catch {
          /* ignore */
        }
        if (!recent.length) {
          ctx.ui.notify("No sessions found to merge.", "warning");
          return;
        }
        const curFile = ctx.sessionManager.getSessionFile();
        const opts = recent.map((s) => ({
          label: `${s.name || s.firstMessage.slice(0, 60) || "(empty)"} · ${s.id.slice(0, 8)}${s.path === curFile ? " (current)" : ""}`,
          path: s.path,
        }));
        const choice = await ctx.ui.select("Merge session (recent)", opts.map((o) => o.label));
        if (!choice) return;
        const hit = opts.find((o) => o.label === choice);
        if (!hit) return;
        ids = [hit.path];
      }

      const done: Merged[] = [];
      for (const id of ids) done.push(await mergeOne(pi, ctx, id, { companionOnly: parsed.companionOnly }));
      const blocks = done.map((d) => d.block).filter(Boolean).join("\n\n");
      const next = [parsed.draft, blocks].filter(Boolean).join("\n\n");
      if (next) { try { ctx.ui.setEditorText(next); } catch { ctx.ui.notify(blocks, "info"); } }
      const level = done.some((d) => d.level === "error") ? "error" : done.some((d) => d.level === "warning") ? "warning" : "info";
      ctx.ui.notify(`${parsed.companionOnly ? "" : "Merged → editor (not submitted): "}${done.map((d) => d.msg).join(" | ")}`, level);
    },
  });
}
