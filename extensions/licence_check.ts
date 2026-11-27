// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// /licence-check logic: REUSE lint (offline, always) and SCANOSS snippet scan (opt-in: sends fingerprints to the SCANOSS API).
import { resolve } from "node:path";

export interface Flags { path: string; snippets: boolean }
export interface Planned { label: "reuse" | "scanoss"; cmd: string; args: string[] }

export function parseArgs(args: string, cwd: string): Flags {
  const words = args.trim().split(/\s+/).filter(Boolean);
  const snippets = words.includes("--snippets");
  const rest = words.filter((w) => w !== "--snippets");
  return { path: rest[0] ? resolve(cwd, rest[0]) : cwd, snippets };
}

export function planCommands(f: Flags): Planned[] {
  const plan: Planned[] = [{ label: "reuse", cmd: "uvx", args: ["--quiet", "--from", "reuse[charset-normalizer]", "reuse", "--root", f.path, "lint", "--json"] }];
  if (f.snippets) plan.push({ label: "scanoss", cmd: "uvx", args: ["--quiet", "--from", "scanoss", "scanoss-py", "scan", f.path] });
  return plan;
}

export function summarizeReuse(json: string): string {
  const r = JSON.parse(json);
  const nc = r.non_compliant ?? {};
  const total = r.summary?.files_total ?? 0;
  if (r.summary?.compliant) return `REUSE: compliant, ${total} files`;
  const parts = [`REUSE: ${total} files`];
  if (nc.missing_licensing_info?.length) parts.push(`${nc.missing_licensing_info.length} without licence`);
  if (nc.missing_copyright_info?.length) parts.push(`${nc.missing_copyright_info.length} without copyright`);
  if (nc.missing_licenses?.length) parts.push(`licence text missing in LICENSES/: ${nc.missing_licenses.join(", ")}`);
  if (nc.bad_licenses?.length) parts.push(`bad ids: ${nc.bad_licenses.join(", ")}`);
  const sample = (nc.missing_licensing_info ?? []).slice(0, 5);
  return parts.join(", ") + (sample.length ? `\n  e.g. ${sample.join(", ")}` : "");
}

interface Match { id: string; matched?: string; purl?: string[]; licenses?: { name: string }[] }

export function summarizeScanoss(json: string): string {
  const r = JSON.parse(json) as Record<string, Match[]>;
  const hits = Object.entries(r).flatMap(([file, ms]) =>
    ms.filter((m) => m.id !== "none").map((m) => `  ${file}: ${m.id} ${m.matched ?? ""} ${m.purl?.[0] ?? ""} [${(m.licenses ?? []).map((l) => l.name).join(", ") || "licence unknown"}]`));
  return hits.length ? `SCANOSS: ${hits.length} match(es) with known code\n${hits.join("\n")}` : "SCANOSS: no matches with known code";
}
