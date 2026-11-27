// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// /focus — brief working view (attention, not priority).
// Shows a widget above the editor: a rolling log of the recent turn events,
// like Claude Code's brief mode. Each line is either a work aggregate
// ("Edited N files +N, read N, ran N agents, N tools, N shell cmds") or a
// question event ("Question Options - selected 1, 3, 5"). Most recent at the
// bottom; the last line is the active one.
// While a subagent runs: "✻ Waiting for N background agent(s) to finish".
// Toggle with /focus. Zero model tokens (TUI only).
//
// What this CAN do: show the aggregate + question history as a widget.
// What it CANNOT do without forking pi: hide the transcript entries themselves
// and collapse a whole turn to one clickable line (needs a pi-core turn-renderer
// hook). Pair with Ctrl+O to collapse
// individual tool output.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface TurnCounts {
  edits: number;
  addedLines: number;
  reads: number;
  agents: number;
  tools: number;
  shell: number;
}
function emptyCounts(): TurnCounts {
  return { edits: 0, addedLines: 0, reads: 0, agents: 0, tools: 0, shell: 0 };
}
function aggregateLine(c: TurnCounts): string {
  const parts: string[] = [];
  if (c.edits) parts.push(`Edited ${c.edits} file${c.edits > 1 ? "s" : ""}${c.addedLines ? ` +${c.addedLines}` : ""}`);
  if (c.reads) parts.push(`read ${c.reads} file${c.reads > 1 ? "s" : ""}`);
  if (c.agents) parts.push(`ran ${c.agents} agent${c.agents > 1 ? "s" : ""}`);
  if (c.tools) parts.push(`called ${c.tools} tool${c.tools > 1 ? "s" : ""}`);
  if (c.shell) parts.push(`ran ${c.shell} shell command${c.shell > 1 ? "s" : ""}`);
  return parts.join(", ") || "working…";
}

// A line in the rolling log.
interface FocusLine {
  kind: "work" | "question";
  text: string;
}

export default function (pi: ExtensionAPI) {
  let enabled = false;
  let counts = emptyCounts();
  let runningAgents = 0;
  const lines: FocusLine[] = []; // most recent at the bottom
  const MAX_LINES = 6;
  // Pending question (call seen, result not yet): { id, question, optionLabels }
  const pendingQ: Map<string, { question: string; labels: string[] }> = new Map();

  function pushLine(line: FocusLine) {
    lines.push(line);
    if (lines.length > MAX_LINES) lines.shift();
  }

  function render(ctx: any) {
    if (!enabled) {
      try { ctx.ui.setWidget("focus", undefined); } catch { /* ignore */ }
      return;
    }
    const out: string[] = [];
    if (runningAgents > 0) {
      out.push(`✻ Waiting for ${runningAgents} background agent${runningAgents > 1 ? "s" : ""} to finish`);
    }
    for (const l of lines) {
      const mark = l.kind === "question" ? "❓ " : "✻ ";
      out.push(`${mark}${l.text}`);
    }
    if (out.length === 0) out.push("✻ working…");
    try {
      ctx.ui.setWidget("focus", out, { position: "above" });
    } catch {
      ctx.ui.setWidget("focus", out);
    }
  }

  pi.registerCommand("focus", {
    description: "Toggle brief working view (aggregate + question history widget)",
    handler: async (_args, ctx) => {
      enabled = !enabled;
      ctx.ui.notify(`focus view ${enabled ? "on" : "off"}`, "info");
      render(ctx);
    },
  });

  pi.on("turn_start", async () => {
    counts = emptyCounts();
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!enabled) return;
    const name = (event as any).toolName ?? "";
    const input = (event as any).input ?? {};
    const id = (event as any).toolCallId ?? "";

    if (name === "question") {
      // One question tool call may carry multiple questions → one line each.
      const questions: any[] = Array.isArray(input.questions) ? input.questions : [];
      for (let qi = 0; qi < questions.length; qi++) {
        const q = questions[qi];
        const opts: any[] = Array.isArray(q.options) ? q.options : [];
        const labels = opts.map((o: any) => String(o.label ?? o));
        const ms = q.multiSelect ? " (multi)" : "";
        pushLine({ kind: "question", text: `Q${qi + 1}${ms} Options — ${labels.map((l, i) => `${i + 1}. ${l}`).join("  ")}` });
      }
      // Store the batch size + first id for result matching.
      pendingQ.set(id, { question: questions.length > 0 ? String(questions[0].question ?? "") : "", labels: [] });
      render(ctx);
      return;
    }

    counts.tools++;
    if (name === "bash") counts.shell++;
    else if (name === "edit") {
      counts.edits++;
      const edits = Array.isArray(input.edits) ? input.edits : [];
      for (const e of edits) if (e?.newText) counts.addedLines += String(e.newText).split("\n").length;
    } else if (name === "write") {
      counts.edits++;
      if (typeof input.content === "string") counts.addedLines += input.content.split("\n").length;
    } else if (name === "read") counts.reads++;
    else if (name === "subagent") { counts.agents++; runningAgents++; }
    render(ctx);
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!enabled) return;
    const name = (event as any).toolName ?? "";
    const id = (event as any).toolCallId ?? "";
    if (name === "subagent" && runningAgents > 0) { runningAgents--; render(ctx); return; }
    if (name !== "question") return;
    // Question answered: update the last N question lines (one per question in the batch).
    pendingQ.delete(id);
    const content = (event as any).content ?? [];
    const text = content.filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ");
    // Result text has one block per question: "Q1: <q>\nUser selected: N. <label>" (or wrote/cancelled).
    const qBlocks = text.split(/\n\s*Q\d+:/).filter(Boolean);
    // Walk the lines backwards, updating each question line.
    let lineIdx = lines.length - 1;
    let blockIdx = qBlocks.length - 1;
    while (lineIdx >= 0 && blockIdx >= 0) {
      if (lines[lineIdx].kind !== "question") { lineIdx--; continue; }
      const block = qBlocks[blockIdx];
      let sel = "";
      const m = block.match(/selected:\s*([\d,\s]+)/i);
      if (m) sel = `selected ${m[1].trim()}`;
      else if (/wrote:/i.test(block)) sel = "wrote";
      else if (/skipped|cancelled/i.test(block)) sel = "skipped";
      lines[lineIdx].text = `${lines[lineIdx].text} → ${sel}`;
      lineIdx--; blockIdx--;
    }
    render(ctx);
  });

  // On settle: snapshot the aggregate as a work line, reset counts.
  pi.on("agent_settled", async (_e, ctx) => {
    if (!enabled) return;
    if (counts.tools > 0 || counts.edits > 0 || counts.reads > 0 || counts.shell > 0) {
      pushLine({ kind: "work", text: aggregateLine(counts) });
    }
    counts = emptyCounts();
    render(ctx);
  });
}
