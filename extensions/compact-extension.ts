// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// /compact+ — preserve the user's key prompts VERBATIM across every compaction.
// Default pi compaction summarizes everything into a narrative, which can drop the
// user's exact intent. /compact+ replaces the summary with: verbatim user prompts
// (lengthy pasted quotes/logs/code stripped — the model can find those in the transcript
// if needed) + carried previous summary + file ops + tool counts.
// Always on (no setting, no command).
// Deterministic: zero extra model tokens (replaces the default compaction model call).
// This is the "context engineering" the user asked for, for EVERY compaction.
//
// Not a fork: uses pi's session_before_compact extension hook (provide custom summary).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Extract text from a user message (string or content blocks).
function userText(msg: any): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  }
  return "";
}

// Trim lengthy quotes/logs/code from a user prompt, keep the user's own prose verbatim.
function trimPrompt(raw: string): string {
  let s = raw;
  // Strip fenced code blocks.
  s = s.replace(/```[\s\S]*?```/g, "[code omitted]");
  // Strip indented log-ish blocks: runs of lines >120 chars or with timestamp+level patterns.
  s = s
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true; // keep blank lines
      if (t.length > 180) return false; // very long line → likely pasted
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t)) return false; // log timestamp
      if (/^(DEBUG|INFO|WARN|ERROR|TRACE)\b/i.test(t)) return false; // log level
      return true;
    })
    .join("\n");
  // Cap each prompt to a useful length, keeping head + tail with a marker.
  const MAX = 1200;
  if (s.length > MAX) {
    const head = s.slice(0, Math.floor(MAX * 0.7));
    const tail = s.slice(-Math.floor(MAX * 0.2));
    s = `${head}\n[…] \n${tail}`;
  }
  return s.trim();
}

function countTools(messages: any[]): { tools: number; shell: number; edits: number; reads: number } {
  let tools = 0, shell = 0, edits = 0, reads = 0;
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === "toolCall") {
          tools++;
          if (b.name === "bash") shell++;
          else if (b.name === "edit") edits++;
          else if (b.name === "read") reads++;
        }
      }
    }
  }
  return { tools, shell, edits, reads };
}

export default function (pi: ExtensionAPI) {
  pi.on("session_before_compact", async (event, _ctx) => {
    const { preparation } = event;
    const msgs = preparation.messagesToSummarize as any[];

    // Verbatim user prompts (trimmed of lengthy quotes).
    const prompts: string[] = [];
    for (const m of msgs) {
      if (m.role === "user" && !m.customType) {
        const t = trimPrompt(userText(m));
        if (t) prompts.push(t);
      }
    }

    const counts = countTools(msgs);
    const fo = preparation.fileOps as any;
    const readList = fo?.read ? Array.from(fo.read) as string[] : [];
    const modifiedList = [
      ...(fo?.edited ? Array.from(fo.edited) as string[] : []),
      ...(fo?.written ? Array.from(fo.written) as string[] : []),
    ];

    const parts: string[] = [];
    parts.push("# Compact+ (verbatim user prompts)");
    if (preparation.previousSummary) {
      parts.push(`## Carried summary\n${preparation.previousSummary.trim()}`);
    }
    if (prompts.length) {
      parts.push("## User prompts (verbatim, lengthy quotes trimmed)");
      prompts.forEach((p, i) => parts.push(`### Prompt ${i + 1}\n${p}`));
    } else {
      parts.push("## User prompts (verbatim)\n(none in the summarized span)");
    }
    parts.push(
      "## Activity in summarized span",
      `- tool calls: ${counts.tools} (shell ${counts.shell}, edits ${counts.edits}, reads ${counts.reads})`,
    );
    if (readList.length) parts.push(`- files read: ${readList.join(", ")}`);
    if (modifiedList.length) parts.push(`- files modified: ${modifiedList.join(", ")}`);

    const summary = parts.join("\n\n");

    return {
      compaction: {
        summary,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
      },
    };
  });
}
