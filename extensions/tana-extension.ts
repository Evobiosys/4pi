// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

// Tana MCP extension for Pi. Proxies the Tana Outliner app's local MCP server
// (127.0.0.1:8262). Token resolution:
//   1. process.env.TANA_MCP_TOKEN  2. ~/.pi/tana-token

const TANA_MCP_URL = "http://127.0.0.1:8262/mcp";

function getToken(): string {
  if (process.env.TANA_MCP_TOKEN) return process.env.TANA_MCP_TOKEN;
  try {
    const t = readFileSync(join(homedir(), ".pi", "tana-token"), "utf-8").trim();
    if (t) return t;
  } catch {}
  throw new Error("Tana token not found. Set TANA_MCP_TOKEN in ~/.zshrc or write token to ~/.pi/tana-token");
}

function piResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

let reqId = 0;

export async function mcpCall(toolName: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const id = String(++reqId);
  const res = await fetch(TANA_MCP_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${getToken()}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: toolName, arguments: args } }),
    signal,
  });
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const text = await res.text();
    for (const line of text.split("\n").filter(l => l.startsWith("data: ")).reverse()) {
      try { return JSON.parse(line.slice(6)); } catch { continue; }
    }
    throw new Error("No parseable SSE frame");
  }
  return await res.json();
}

export function extractText(result: unknown): string {
  const r = result as { result?: { content?: { text?: string }[] } };
  return r?.result?.content?.[0]?.text ?? JSON.stringify(result);
}

const StrReplace = Type.Object({
  old_string: Type.String({ description: "Text to find (empty string matches absent/empty)" }),
  new_string: Type.String({ description: "Replacement text (empty string clears)" }),
  replace_all: Type.Optional(Type.Boolean({ description: "Replace all occurrences" })),
});

export default function (pi: ExtensionAPI) {

  pi.registerTool({
    name: "tana_list_workspaces",
    label: "Tana: List Workspaces",
    description: "List available Tana workspaces. Run this first to get a workspaceId for other Tana tools.",
    parameters: Type.Object({}),
    async execute(_id, _p, signal) {
      return piResult(extractText(await mcpCall("list_workspaces", {}, signal)));
    },
  });

  pi.registerTool({
    name: "tana_search",
    label: "Tana: Search Nodes",
    description: "Search for nodes in Tana by text query (substring match on node names).",
    parameters: Type.Object({
      query: Type.String({ description: "Search query (substring, case-insensitive)" }),
      workspaceId: Type.String({ description: "Workspace ID (get from tana_list_workspaces)" }),
      limit: Type.Optional(Type.Number({ description: "Max results (default 50)", default: 50 })),
    }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("search_nodes", {
        query: { textContains: p.query },
        workspaceIds: [p.workspaceId],
        ...(p.limit ? { limit: p.limit } : {}),
      }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_read",
    label: "Tana: Read Node",
    description: "Read the content of a Tana node by its ID.",
    parameters: Type.Object({ nodeId: Type.String({ description: "Node ID to read" }) }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("read_node", { nodeId: p.nodeId }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_get_children",
    label: "Tana: Get Children",
    description: "Get child nodes of a Tana node.",
    parameters: Type.Object({ nodeId: Type.String({ description: "Node ID" }) }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("get_children", { nodeId: p.nodeId }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_today",
    label: "Tana: Today's Node",
    description: "Get or create today's calendar node in Tana.",
    parameters: Type.Object({ workspaceId: Type.String({ description: "Workspace ID" }) }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("get_or_create_calendar_node", { workspaceId: p.workspaceId, granularity: "day" }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_import",
    label: "Tana: Import Paste",
    description: "Create nodes in Tana using Tana Paste format. Always include #ai-formulated tag on every top-level node.",
    parameters: Type.Object({
      content: Type.String({ description: "Tana Paste formatted content" }),
      parentNodeId: Type.Optional(Type.String({ description: "Parent node ID (use today's node ID if not specified)" })),
    }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("import_tana_paste", {
        content: p.content,
        ...(p.parentNodeId ? { parentNodeId: p.parentNodeId } : {}),
      }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_move_node",
    label: "Tana: Move Node",
    description: "Move a node to a new parent and/or position. Use position before/after with referenceNodeId (a sibling of the target) to reorder; start/end to place at top/bottom.",
    parameters: Type.Object({
      nodeId: Type.String({ description: "Node ID to move" }),
      targetNodeId: Type.String({ description: "Destination parent node ID" }),
      position: Type.Optional(Type.Union([Type.Literal("start"), Type.Literal("end"), Type.Literal("after"), Type.Literal("before")], { description: "Where under the target (default end)" })),
      referenceNodeId: Type.Optional(Type.String({ description: "Sibling of target; required for before/after" })),
      sourceParentId: Type.Optional(Type.String({ description: "Source parent to move from (default: node owner)" })),
      keepSourceReference: Type.Optional(Type.Boolean({ description: "Keep a reference under the source parent (default false)" })),
    }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("move_node", {
        nodeId: p.nodeId, targetNodeId: p.targetNodeId,
        ...(p.position ? { position: p.position } : {}),
        ...(p.referenceNodeId ? { referenceNodeId: p.referenceNodeId } : {}),
        ...(p.sourceParentId ? { sourceParentId: p.sourceParentId } : {}),
        ...(p.keepSourceReference ? { keepSourceReference: p.keepSourceReference } : {}),
      }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_edit_node",
    label: "Tana: Edit Node",
    description: "Edit a node's name and/or description via search-and-replace. Provide old_string (current text) and new_string (replacement). For a full rename, set old_string to the entire current name. Use HTML tags for formatting (not markdown).",
    parameters: Type.Object({
      nodeId: Type.String({ description: "Node ID to edit" }),
      name: Type.Optional(StrReplace),
      description: Type.Optional(StrReplace),
    }),
    async execute(_id, p, signal) {
      const args: Record<string, unknown> = { nodeId: p.nodeId };
      if (p.name) args.name = p.name;
      if (p.description) args.description = p.description;
      return piResult(extractText(await mcpCall("edit_node", args, signal)));
    },
  });

  pi.registerTool({
    name: "tana_check_node",
    label: "Tana: Check Node",
    description: "Check a node's checkbox (mark done/complete).",
    parameters: Type.Object({ nodeId: Type.String({ description: "Node ID to check" }) }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("check_node", { nodeId: p.nodeId }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_uncheck_node",
    label: "Tana: Uncheck Node",
    description: "Uncheck a node's checkbox (mark not done).",
    parameters: Type.Object({ nodeId: Type.String({ description: "Node ID to uncheck" }) }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("uncheck_node", { nodeId: p.nodeId }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_trash_node",
    label: "Tana: Trash Node",
    description: "Move a node to trash (soft delete; restorable). Cannot trash special/calendar/system nodes.",
    parameters: Type.Object({ nodeId: Type.String({ description: "Node ID to trash" }) }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("trash_node", { nodeId: p.nodeId }, signal)));
    },
  });

  pi.registerTool({
    name: "tana_open_node",
    label: "Tana: Open Node",
    description: "Open a node in the Tana desktop app. Use after finding/creating a node to navigate the user to it.",
    parameters: Type.Object({
      nodeId: Type.String({ description: "Node ID to open" }),
      openType: Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("panel"), Type.Literal("tab")], { description: "current (default) | panel | tab" })),
    }),
    async execute(_id, p, signal) {
      return piResult(extractText(await mcpCall("open_node", { nodeId: p.nodeId, ...(p.openType ? { openType: p.openType } : {}) }, signal)));
    },
  });
}
