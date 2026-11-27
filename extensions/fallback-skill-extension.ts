// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// /fallbackback (alias /fallback-back) — skill body search fallback.
// When pi's description-based skill routing doesn't surface the right skill, this
// searches the BODIES of all discovered skills for a query and returns ranked matches.
// Full-body skill search (index + rank), zero model tokens:
// pure filesystem walk + case-insensitive text matching.
// Scans conventional skill dirs: ~/.pi/agent/skills, ~/.agents/skills, <cwd>/.pi/skills,
// plus any from ~/.pi/skill-paths.json (one path per line, or JSON array).
// Not a fork: a command-only extension (no always-on tool declaration → zero model tokens).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

interface SkillHit {
  dir: string;
  name: string;
  description: string;
  score: number;
  snippet: string;
}

const DEFAULT_DIRS = [
  join(homedir(), ".pi", "agent", "skills"),
  join(homedir(), ".agents", "skills"),
];

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readSkillMd(dir: string): Promise<{ name: string; description: string; body: string } | null> {
  const md = join(dir, "SKILL.md");
  if (!(await exists(md))) return null;
  let text: string;
  try {
    text = await readFile(md, "utf8");
  } catch {
    return null;
  }
  // Parse frontmatter for name + description.
  let name = dir.split("/").pop() || dir;
  let description = "";
  const fm = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (fm) {
    const header = fm[1];
    const body = fm[2];
    const nm = header.match(/^name:\s*(.+)$/m);
    if (nm) name = nm[1].trim();
    const dm = header.match(/^description:\s*([\s\S]+?)(?=\n\w+:|$)/m);
    if (dm) description = dm[1].trim().replace(/^['"]|['"]$/g, "");
    else description = body.split("\n").find((l) => l.trim())?.trim() || "";
  } else {
    description = text.split("\n").find((l) => l.trim())?.trim() || "";
  }
  return { name, description, body: text };
}

async function scanDirs(dirs: string[]): Promise<{ dir: string; name: string; description: string; body: string }[]> {
  const out: { dir: string; name: string; description: string; body: string }[] = [];
  for (const d of dirs) {
    if (!(await exists(d))) continue;
    let entries: string[];
    try {
      entries = await readdir(d);
    } catch {
      continue;
    }
    for (const e of entries) {
      const sub = join(d, e);
      const s = await stat(sub).catch(() => null);
      if (!s || !s.isDirectory()) continue;
      const parsed = await readSkillMd(sub);
      if (parsed) out.push({ dir: sub, ...parsed });
    }
  }
  return out;
}

async function extraDirs(cwd: string): Promise<string[]> {
  const dirs: string[] = [join(cwd, ".pi", "skills")];
  const cfg = join(homedir(), ".pi", "skill-paths.json");
  try {
    const raw = await readFile(cfg, "utf8").catch(() => "");
    if (raw) {
      const trimmed = raw.trim();
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) dirs.push(...arr.filter((x) => typeof x === "string"));
      } catch {
        // one path per line
        dirs.push(...trimmed.split("\n").map((l) => l.trim()).filter(Boolean));
      }
    }
  } catch {
    /* ignore */
  }
  return dirs;
}

function scoreSkill(skill: { name: string; description: string; body: string }, q: string): number {
  const ql = q.toLowerCase();
  const terms = ql.split(/\s+/).filter(Boolean);
  let score = 0;
  const nameL = skill.name.toLowerCase();
  const descL = skill.description.toLowerCase();
  const bodyL = skill.body.toLowerCase();
  for (const t of terms) {
    if (nameL.includes(t)) score += 5;
    if (descL.includes(t)) score += 3;
    if (bodyL.includes(t)) score += 1;
  }
  return score;
}

function snippet(body: string, q: string): string {
  const i = body.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return body.slice(0, 120).replace(/\n/g, " ");
  const start = Math.max(0, i - 60);
  return body.slice(start, start + 160).replace(/\n/g, " ");
}

async function doSearch(query: string, cwd: string): Promise<SkillHit[]> {
  const dirs = [...DEFAULT_DIRS, ...(await extraDirs(cwd))];
  const skills = await scanDirs(dirs);
  const hits: SkillHit[] = [];
  for (const s of skills) {
    const score = scoreSkill(s, query);
    if (score > 0) {
      hits.push({ dir: s.dir, name: s.name, description: s.description, score, snippet: snippet(s.body, query) });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, 12);
}

function renderHits(hits: SkillHit[]): string[] {
  return hits.map((h, i) => {
    const d = h.description ? ` — ${h.description}` : "";
    return `${i + 1}. ${h.name}${d}\n   ${h.dir}\n   ${h.snippet}`;
  });
}

export default function (pi: ExtensionAPI) {
  async function runFallback(args: string, ctx: any) {
    const query = args.trim();
    if (!query) {
      ctx.ui.notify("usage: /fallbackback <query>", "warning");
      return;
    }
    const hits = await doSearch(query, ctx.cwd);
    if (hits.length === 0) {
      ctx.ui.notify(`no skills matched "${query}"`, "info");
      return;
    }
    if (ctx.mode === "tui") {
      const labels = renderHits(hits);
      const picked = await ctx.ui.select(`skill search: "${query}"`, labels);
      if (picked) ctx.ui.notify(`read it: ${hits[labels.indexOf(picked)]?.dir}/SKILL.md`, "info");
    } else {
      ctx.ui.notify(renderHits(hits).join("\n"), "info");
    }
  }

  pi.registerCommand("fallbackback", {
    description: "Skill body search fallback. /fallbackback <query>",
    handler: async (args, ctx) => runFallback(args, ctx),
  });
  // Alias (one word, hyphenated).
  pi.registerCommand("fallback-back", {
    description: "Alias of /fallbackback",
    handler: async (args, ctx) => runFallback(args, ctx),
  });

  // Model-callable tool: lets the agent search skill bodies itself when pi's
  // description-only routing doesn't surface the right skill. ~150 tokens always-on (tool declaration, cached → amortized ~0).
  pi.registerTool({
    name: "skill_search",
    label: "Skill search",
    description:
      "Search the BODIES of all available skills (not just their short descriptions) for a query. Use when you suspect a skill exists for this task but none of the advertised skill names/descriptions match. Returns ranked matches with a snippet and the SKILL.md path to read.",
    parameters: Type.Object({
      query: Type.String({ description: "What to search for in skill bodies" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const hits = await doSearch(params.query, ctx.cwd);
      if (hits.length === 0) {
        return {
          content: [{ type: "text", text: `No skills matched "${params.query}".` }],
          details: { query: params.query, hits: [] },
        };
      }
      const text = hits
        .map(
          (h, i) =>
            `${i + 1}. ${h.name} — ${h.description}\n   ${h.dir}/SKILL.md\n   ${h.snippet}`,
        )
        .join("\n\n");
      return {
        content: [
          { type: "text", text: `${hits.length} skill match(es) for "${params.query}":\n\n${text}` },
        ],
        details: { query: params.query, hits },
      };
    },
  });
}
