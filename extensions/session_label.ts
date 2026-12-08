// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// 1-3 word topic label for a whole session ("fyi", "desktop chips"), used as the context part of the session name
// when SesPrio has none. pc24 first (tunnel :11435, only when the off switch file is absent), else Haiku via claude -p.
// Zero system-prompt tokens; runs only at user-prompt counts 1,3,8,20,50.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PC24_URL = "http://localhost:11435/api/chat";
const PC24_MODEL = "qwen3.6:35b-64k";
const HAIKU = "claude-haiku-5-5";
export const STEPS = [1, 3, 8, 20, 50];
const DIR = join(homedir(), ".pi", "state", "session_labels");

const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join(" ") : "";

export const userPrompts = (entries: any[]): string[] =>
  entries.filter((e) => e?.type === "message" && e.message?.role === "user")
    .map((e) => textOf(e.message.content).replace(/\s+/g, " ").trim()).filter(Boolean);

/** Due when the prompt count has reached the next step beyond the one the stored label was made at. */
export const dueAt = (n: number, doneAt: number): number | undefined => {
  const s = [...STEPS].reverse().find((x) => x <= n);
  return s !== undefined && s > doneAt ? s : undefined;
};

export const labelPrompt = (prompts: string[]): string =>
  `Name this chat session with a topic label of 1 to 3 lowercase words (e.g. "fyi", "desktop chips", "resume names"): what the session is mainly about as a whole, not the latest step. Reply with the label only.\n\nUser prompts, oldest first:\n` +
  prompts.slice(0, 3).map((p) => "- " + p.slice(0, 300)).join("\n") + (prompts.length > 3 ? "\n…\n" + prompts.slice(-3).map((p) => "- " + p.slice(0, 300)).join("\n") : "");

export const cleanLabel = (s: string): string =>
  s.replace(/^[\s"'`*#-]+|[\s"'`*.]+$/g, "").replace(/^label:\s*/i, "").split(/\n/)[0].split(/\s+/).slice(0, 3).join(" ").toLowerCase().slice(0, 30);

async function viaPc24(p: string): Promise<string> {
  if (existsSync(join(homedir(), ".claude", "pc24-off"))) return "";
  try {
    const r = await fetch(PC24_URL, { method: "POST", signal: AbortSignal.timeout(25_000), headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: PC24_MODEL, stream: false, think: false, messages: [{ role: "user", content: p }] }) });
    if (!r.ok) return "";
    return String(((await r.json()) as any)?.message?.content ?? "");
  } catch { return ""; }
}

const viaHaiku = (p: string): Promise<string> => new Promise((res) => {
  const c = execFile("claude", ["-p", "--model", HAIKU, "--tools", "", "--no-session-persistence", "--disable-slash-commands", "--setting-sources", "", "--output-format", "text"],
    { encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 20 }, (err, out) => res(err ? "" : String(out ?? "")));
  c.stdin?.end(p);
});

export async function makeLabel(prompts: string[]): Promise<string> {
  if (!prompts.length) return "";
  const p = labelPrompt(prompts);
  return cleanLabel(await viaPc24(p)) || cleanLabel(await viaHaiku(p));
}

export function readStored(sid: string): { label: string; at: number } {
  try { const j = JSON.parse(readFileSync(join(DIR, sid + ".json"), "utf8")); return { label: String(j.label ?? ""), at: Number(j.at ?? 0) }; } catch { return { label: "", at: 0 }; }
}
export function writeStored(sid: string, label: string, at: number): void {
  try { mkdirSync(DIR, { recursive: true }); writeFileSync(join(DIR, sid + ".json"), JSON.stringify({ label, at })); } catch { /* best effort */ }
}
