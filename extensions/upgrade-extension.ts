// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// #upgrade marker → Tana daily-note ingestion with the pi-uuid.
//
// When a user line contains #upgrade, the LLM interprets what the user meant and calls the
// tana_upgrade tool; the tool resolves the pi session UUID + the current user-message entry
// id and ingests an interpreted upgrade note into today's Tana daily node.
//
// Token cost: ZERO when idle. The tana_upgrade tool is registered but inactive
// (defaultActive:false), and the <tana-upgrade> prompt section is absent. A before_agent_start
// handler activates the tool (via systemPromptOptions.selectedTools) and injects the directive
// section ONLY on turns whose prompt contains #upgrade. On every other turn nothing reaches the
// model: the tool is undeclared and the section is not diffed in.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync, appendFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Tana unreachable (app closed, MCP server down): the note is queued in this file and the tool SAYS so; the queue
// is flushed into today's daily note by the next #upgrade that reaches Tana (queue locally
// and warn that data fetching is not possible). One JSON object per line.
export const queuePath = () => join(homedir(), ".pi", "tana-upgrade-queue.jsonl");
interface Queued { ts: string; text: string; piUuid: string; entryId?: string; source: string; paste: string }
function enqueue(q: Queued): string { const f = queuePath(); mkdirSync(dirname(f), { recursive: true }); appendFileSync(f, JSON.stringify(q) + "\n", "utf8"); return f; }
function readQueue(): Queued[] { try { return readFileSync(queuePath(), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Queued); } catch { return []; } }
function writeQueue(rows: Queued[]): void { const f = queuePath(); if (!rows.length) { if (existsSync(f)) unlinkSync(f); return; } writeFileSync(f, rows.map(r => JSON.stringify(r)).join("\n") + "\n", "utf8"); }

const mcpUrl = () => process.env.TANA_MCP_URL || "http://127.0.0.1:8262/mcp";   // env read stays: the offline test points it at a fake server
const tanaWorkspace = (): string => { const w = process.env.TANA_WORKSPACE_ID; if (!w) throw new Error("TANA_WORKSPACE_ID is not set (id of your Tana workspace holding the daily notes)"); return w; };
const TOOL = "tana_upgrade";
const SECTION = "tana-upgrade";
// #ai-formulated referenced by NAME in Tana Paste (the proven form theonething-extension uses;
// paste syntax uses the visible tag name).

// #upgrade as a hashtag: a non-word char (or start) before #, then upgrade + optional plural,
// then a word boundary. Case-insensitive. Excludes #upgraded (different word); admits #upgrades.
const UPGRADE_RE = /(^|[^\w#])#upgrade(s)?\b/i;

const DIRECTIVE = `The user wrote "#upgrade" on one or more lines — a marker to capture an upgrade/improvement idea in Tana. For EACH such line:
1. Interpret what the user meant: expand the terse marker into a clear, concise upgrade note. If the "#upgrade" line is empty or terse, infer the intended improvement from the current task and conversation context (what is being worked on, the improvement implied).
2. Call the ${TOOL} tool with text = your interpretation, and source = the original line the user wrote (verbatim, including the #upgrade tag).
Then continue your normal response. The tool resolves the pi message UUID and ingests into today's Tana daily note automatically — do NOT call tana_today or tana_import yourself for this.`;

function getToken(): string {
  if (process.env.TANA_MCP_TOKEN) return process.env.TANA_MCP_TOKEN;
  try {
    const t = readFileSync(join(homedir(), ".pi", "tana-token"), "utf-8").trim();
    if (t) return t;
  } catch {}
  throw new Error("Tana token not found. Set TANA_MCP_TOKEN in ~/.zshrc or write token to ~/.pi/tana-token");
}

let reqId = 0;
async function mcpCall(tool: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const res = await fetch(mcpUrl(), {
    method: "POST",
    headers: { Authorization: `Bearer ${getToken()}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: String(++reqId), method: "tools/call", params: { name: tool, arguments: args } }),
    signal,
  });
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const txt = await res.text();
    for (const line of txt.split("\n").filter(l => l.startsWith("data: ")).reverse()) {
      try { return JSON.parse(line.slice(6)); } catch { continue; }
    }
    throw new Error("No parseable SSE frame from Tana MCP");
  }
  return await res.json();
}
function extractText(r: any): string { return r?.result?.content?.[0]?.text ?? JSON.stringify(r); }
// import_tana_paste echoes the created node as `- <name> ("...") - <nodeId> ("...")`; grab the id.
function parseCreatedId(text: string): string | undefined {
  const m = /-\s([A-Za-z0-9_-]+)\s*\("/.exec(text);
  return m ? m[1] : undefined;
}

function messageText(m: any): string {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
  return "";
}
function lastUserEntry(sm: any): any | undefined {
  const branch: any[] = sm.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "message" && e.message && e.message.role === "user") return e;
  }
  return undefined;
}
function upgradeLines(text: string): string[] {
  return text.split("\n").filter(l => UPGRADE_RE.test(l)).map(l => l.trim());
}
function clean(s: string): string { return s.replace(/\r?\n/g, " ").trim(); }

export default function (pi: ExtensionAPI) {
  // Activate the tool + inject the directive only on #upgrade turns. selectedTools is a fresh
  // normalized copy per turn (see normalizeBuildSystemPromptOptions), so pushing here is safe and
  // per-turn; on #upgrade-absent turns the tool stays undeclared and the section stays out.
  pi.on("before_agent_start", async (event) => {
    // 1.2.0: this also fires for runs started by sendMessage({triggerTurn:true}); those are
    // "custom" events with no prompt. Only user prompts can carry #upgrade.
    if (event.messageType !== "user" || !UPGRADE_RE.test(event.prompt)) return;
    const sel = event.systemPromptOptions.selectedTools;
    if (!sel.includes(TOOL)) sel.push(TOOL);
    event.systemPromptOptions.sections[SECTION] = DIRECTIVE;
  });

  pi.registerTool({
    name: TOOL,
    label: "Tana: Ingest #upgrade",
    description: `Ingest an upgrade/improvement note into today's Tana daily note, tagged with the pi message UUID. Use when the user writes "#upgrade" on a line: pass your interpretation of what they meant as text, and the original line as source. Resolves the pi session/message UUID automatically — do not call tana_today or tana_import for this.`,
    promptSnippet: "Ingest a #upgrade-line note into today's Tana daily note with the pi message UUID.",
    exposure: "direct",
    defaultActive: false,
    parameters: Type.Object({
      text: Type.String({ description: "Your interpretation of the upgrade/improvement the user meant (concise, actionable note text)." }),
      source: Type.Optional(Type.String({ description: "The original line the user wrote containing #upgrade (verbatim)." })),
    }),
    async execute(_id, p, signal, _onUpdate, ctx) {
      const text = clean(p.text);
      if (!text) throw new Error("text is required (the interpreted upgrade note)");

      // pi-uuid: the short session id shown in the footer ("pi" + first 8 hex of the session
      // UUID), matching session-uuid-footer.ts. pi-msg: the user-message entry id (locates the line).
      const sessionId: string = ctx.sessionManager.getSessionId();
      const piUuid: string = sessionId ? (/^pi\d{6}/.test(sessionId) ? sessionId : `pi${sessionId.slice(0, 8)}`) : "pi-no-session";
      const uEntry = lastUserEntry(ctx.sessionManager);
      const entryId: string | undefined = uEntry?.id;
      const src: string = p.source ? clean(p.source) : upgradeLines(messageText(uEntry?.message)).join(" | ");

      // Tana Paste: interpreted note + tags, with pi-uuid / pi-msg / source as child nodes.
      const lines = [`- ${text} #upgrade #ai-formulated`, `  - pi-uuid: ${piUuid}`];
      if (entryId) lines.push(`  - pi-msg: ${entryId}`);
      if (src) lines.push(`  - source: ${src}`);
      const paste = lines.join("\n");

      // Today's Tana daily node (idempotent — created once per day). Unreachable → queue locally and say so.
      const workspaceId = tanaWorkspace();
      let todayRes: unknown;
      try { todayRes = await mcpCall("get_or_create_calendar_node", { workspaceId, granularity: "day" }, signal); }
      catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        const f = enqueue({ ts: new Date().toISOString(), text, piUuid, entryId, source: src, paste });
        const n = readQueue().length;
        const msg = `⚠️ Tana is unreachable (${why}). Saved the note locally (queued, ${n} waiting in ${f}); the next #upgrade that reaches Tana ingests it. Fetching data from Tana is not possible right now.`;
        return { content: [{ type: "text" as const, text: msg }], details: { queued: true, path: f, piUuid, entryId, source: src } };
      }
      let todayId: string;
      try { todayId = JSON.parse(extractText(todayRes)).nodeId; }
      catch { throw new Error(`Could not parse today's Tana node: ${extractText(todayRes).slice(0, 200)}`); }

      // Tana answers: first the notes queued while it was unreachable (oldest first; a failure keeps the rest queued).
      const queued = readQueue(); let flushed = 0;
      for (const q of queued) {
        try { await mcpCall("import_tana_paste", { content: `${q.paste}\n  - queued: ${q.ts} (Tana was unreachable)`, parentNodeId: todayId }, signal); flushed++; }
        catch { break; }
      }
      if (flushed) writeQueue(queued.slice(flushed));

      const importRes = await mcpCall("import_tana_paste", { content: paste, parentNodeId: todayId }, signal);
      const nodeId = parseCreatedId(extractText(importRes));

      const ok = `Ingested upgrade note into today's Tana daily note${nodeId ? ` (node ${nodeId})` : ""}.\npi-uuid: ${piUuid}${entryId ? ` · pi-msg: ${entryId}` : ""}${flushed ? `\nAlso ingested ${flushed} queued note(s) saved while Tana was unreachable.` : ""}`;
      return { content: [{ type: "text" as const, text: ok }], details: { nodeId, piUuid, entryId, source: src, flushed } };
    },
  });
}
