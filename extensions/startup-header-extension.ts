// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Minimal startup header: "Pi v<x>" + a clickable "System Setup" line.
// Click "System Setup" → expands to the full resource listing (Context, Skills,
// Prompts, Extensions) reconstructed by scanning the same dirs pi scans. Click
// again → collapses. Text is selectable (drag-select copies; a bare click toggles).
//
// Pair with quietStartup: true so the built-in empty header shows no key-hint flash
// and the native resource listing stays hidden; this extension owns the whole header.
//
// Fragile by design (user-accepted): reimplements pi's resource discovery from the
// filesystem. Drifts from pi's loader (no scope grouping, no package-resolved npm
// internals, no collision dedup beyond path) but shows the same items. Reload-safe:
// session_start re-fires on /reload, recomputing the listing.
//
// Zero model tokens: setHeader + handleMouse only, never injected.

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readSkillName(md: string): Promise<string | null> {
  try {
    const text = await readFile(md, "utf8");
    const fm = text.match(/^---\n([\s\S]*?)\n---/);
    if (fm) {
      const nm = fm[1].match(/^name:\s*(.+)$/m);
      if (nm) return nm[1].trim().replace(/^['"]|['"]$/g, "");
    }
  } catch {
    /* ignore */
  }
  return null;
}

function shorten(p: string, home: string): string {
  return p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

async function scanSkills(cwd: string, home: string): Promise<{ name: string; dir: string }[]> {
  const dirs = [
    join(home, ".pi", "agent", "skills"),
    join(home, ".agents", "skills"),
    join(cwd, ".pi", "skills"),
  ];
  try {
    const raw = (await readFile(join(home, ".pi", "skill-paths.json"), "utf8")).trim();
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) dirs.push(...arr.filter((x): x is string => typeof x === "string"));
  } catch {
    /* no extra skill paths */
  }
  const out: { name: string; dir: string }[] = [];
  const seen = new Set<string>();
  for (const d of dirs) {
    if (!(await exists(d))) continue;
    let entries: string[];
    try {
      entries = await readdir(d);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.startsWith(".")) continue;
      const sub = join(d, e);
      const s = await stat(sub).catch(() => null);
      if (!s?.isDirectory()) continue;
      const md = join(sub, "SKILL.md");
      if (!(await exists(md))) continue;
      if (seen.has(sub)) continue;
      seen.add(sub);
      out.push({ name: (await readSkillName(md)) ?? e, dir: sub });
    }
  }
  return out;
}

async function scanPrompts(cwd: string, home: string): Promise<{ name: string; path: string }[]> {
  const dirs = [join(home, ".pi", "agent", "prompts"), join(cwd, ".pi", "prompts")];
  const out: { name: string; path: string }[] = [];
  for (const d of dirs) {
    if (!(await exists(d))) continue;
    let entries: string[];
    try {
      entries = await readdir(d);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.startsWith(".") || !e.endsWith(".md")) continue;
      out.push({ name: e.replace(/\.md$/, ""), path: join(d, e) });
    }
  }
  return out;
}

async function scanExtensions(_cwd: string, home: string): Promise<{ label: string; source: string }[]> {
  const out: { label: string; source: string }[] = [];
  try {
    const settings = JSON.parse(await readFile(join(home, ".pi", "agent", "settings.json"), "utf8"));
    for (const spec of settings.packages ?? []) {
      if (typeof spec !== "string") continue;
      if (spec.startsWith("npm:")) {
        out.push({ label: spec.slice("npm:".length), source: spec });
      } else {
        out.push({ label: basename(spec), source: resolve(join(home, ".pi", "agent"), spec) });
      }
    }
  } catch {
    /* settings unreadable */
  }
  const extDir = join(home, ".pi", "agent", "extensions");
  if (await exists(extDir)) {
    let entries: string[] = [];
    try {
      entries = await readdir(extDir);
    } catch {
      entries = [];
    }
    for (const e of entries) {
      if (e.startsWith(".") || /\.(bak|d\.ts|json|prev)$/.test(e)) continue;
      const sub = join(extDir, e);
      const s = await stat(sub).catch(() => null);
      if (!s) continue;
      if (s.isFile() && /\.(ts|js)$/.test(e)) out.push({ label: e, source: sub });
      else if (s.isDirectory()) out.push({ label: e, source: sub });
    }
  }
  return out;
}

async function buildListing(cwd: string, home: string): Promise<string[]> {
  const lines: string[] = [];
  const contextFiles: string[] = [];
  for (const p of [join(home, ".pi", "agent", "AGENTS.md"), join(cwd, ".pi", "agent", "AGENTS.md")]) {
    if (await exists(p)) contextFiles.push(p);
  }
  if (contextFiles.length > 0) {
    lines.push("[Context]");
    for (const p of contextFiles) lines.push("  " + shorten(p, home));
  }
  const skills = await scanSkills(cwd, home);
  if (skills.length > 0) {
    lines.push("[Skills]");
    for (const s of skills) lines.push(`  ${s.name} — ${shorten(s.dir, home)}`);
  }
  const prompts = await scanPrompts(cwd, home);
  if (prompts.length > 0) {
    lines.push("[Prompts]");
    for (const p of prompts) lines.push(`  /${p.name} — ${shorten(p.path, home)}`);
  }
  const exts = await scanExtensions(cwd, home);
  if (exts.length > 0) {
    lines.push("[Extensions]");
    for (const e of exts) lines.push(`  ${e.label} — ${shorten(e.source, home)}`);
  }
  return lines;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const home = homedir();
    const listing = await buildListing(ctx.cwd, home);
    const state = { expanded: false, listing };
    let currentTheme: Theme | undefined;
    try {
      currentTheme = ctx.ui.theme;
    } catch {
      /* ctx inactive */
    }
    ctx.ui.setHeader((_tui, theme) => {
      currentTheme = theme;
      return {
        render: () => {
          try {
            currentTheme = ctx.ui.theme;
          } catch {
            /* keep last theme */
          }
          const t = currentTheme;
          const dim = (s: string): string => (t ? t.fg("dim", s) : s);
          const accent = (s: string): string => (t ? t.fg("accent", s) : s);
          const head = ` Pi ${dim(`v${VERSION}`)}`;
          const toggle = accent(" System Setup");
          if (!state.expanded) return [head, toggle];
          return [head, toggle, "", ...state.listing.map((l) => dim(l))];
        },
        handleMouse(event) {
          // Line 1 = the "System Setup" toggle row. Drag-select (to copy) is not a
          // "click", so selecting listing text does not toggle.
          if (event.type === "click" && event.y === 1) {
            state.expanded = !state.expanded;
            return { handled: true };
          }
          return undefined;
        },
        invalidate() {},
      };
    });
  });
}
