// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { guardedFetch } from "./egress_guard.ts";
import { MouseRegion, Text, getOsc8LinkAtColumn, hyperlink } from "@earendil-works/pi-tui";
// Tier-flag engine lives in sibling files (tier_commands.ts, tier_query.ts).
import {
  CLAUDE_COMMANDS, parseBangModel, ExpandFlips, PYTHON, claimFreshness, runApprovalCommand, loadResearchSources, loadRealInputs, parseResearchOutput, recordResearchStored,
  refreshBalancesIfDue, renderChoice, researchScript, runDetached, runLatestClaude, runTierCommand, toggleMouseHandler,
  type ChoiceData, type CmdEnv,
} from "./tier_commands.ts";
import { scanKnown } from "./model_known.ts";
import { backTarget, formatChoices, readChoices, recordFor, appendChoice as archiveChoice } from "./tier_choices.ts";
import { PATHS, loadProviderFacts, saveApprovals } from "./stores.ts";
import { sandboxedProvider, type ProviderFact } from "./tier_query.ts";

// One-keystroke tier switches: /o /s /h /f /v. tiers.json is written by a periodic review script
// (the weekly tier-review script): "pick" is the matrix best among ready
// confidential-ok hosts, "fallback" the curated tested model.
//
// Status line (footer extension-status row): only extras, no duplication of the default footer
// (which already shows pi<session id 8> and the model). Shows "subagent running" while a subagent
// is in flight and "sandboxed" on non-EU non-confidential hosts.
//
// Sandbox for non-EU hosts (free endpoints with unknown data terms): only the sandbox tool set is active.
// - File tools are jailed to <sandbox root>/<provider> (created on demand); EU models and
//   Claude can read and integrate those files from outside.
// - public_search / public_fetch are anonymous public access (DuckDuckGo HTML, no cookies, no keys).
// Everything shown to a sandboxed model must be non-private.
interface Target {
  provider: string;
  model: string;
  name: string;
  host: string;
}
interface Tier {
  label: string;
  provider: string;
  model: string | null;
  active: boolean;
  note: string;
  name?: string;
  host?: string;
  source?: string;
  fallback?: Target;
}
interface Status {
  line: string;
  loginNeeded: { tier: string; host: string; model: string; command: string }[];
}

const TIERS_FILE = join(homedir(), ".pi", "agent", "tiers.json");
/**
 * Which providers run jailed: every provider whose facts do not satisfy eu (disputed counts as non-EU), except
 * claude-bridge (the user's own subscription, keeps its tools). Same predicate as the tier query (sandboxedProvider),
 * so the reasoning line matches what applySandbox does. Facts are re-read when the file's mtime changes.
 * Fail closed: unreadable/malformed/empty facts are never cached and sandboxedProvider then jails everything
 * except claude-bridge and ollama.
 */
let factsCache: { mtimeMs: number; facts: Record<string, ProviderFact> } | undefined;
const sandboxFacts = (): Record<string, ProviderFact> => {
  try {
    const mtimeMs = statSync(PATHS.providerFacts).mtimeMs;
    if (factsCache?.mtimeMs !== mtimeMs) {
      const facts = loadProviderFacts().data;
      if (!Object.keys(facts).length) return {};
      factsCache = { mtimeMs, facts };
    }
    return factsCache!.facts;
  } catch { return {}; }
};
const isSandboxProvider = (provider: string): boolean => !!provider && sandboxedProvider(provider, sandboxFacts());
/** Per-model sandbox verdicts of the last tier switch (key provider/id): a model with an eu veto is jailed though its provider is EU. */
const modelSandbox = new Map<string, boolean>();
const SANDBOX_ROOT = process.env.PI_SANDBOX_ROOT ?? join(homedir(), ".pi", "sandbox");
let sandboxDir = join(SANDBOX_ROOT, "nvidia");
let sessionTagId = "nosession";
/** tiers.json is optional: without it the tier commands fall back to the query engine alone. */
const loadTiers = (): Record<string, Tier | Status> => {
  try { return JSON.parse(readFileSync(TIERS_FILE, "utf8")); } catch { return {}; }
};

// Role-based sandbox jails for non-EU hosts (any provider with facts eu !== true, except claude-bridge):
//   MAIN session (orchestrator — has a session file): EXTENSIONS MODE is the DEFAULT jail.
//   Reads+writes jailed to ONLY the root-level *.ts of the extensions workspace (roadmaps,
//   archive, subdirectories refused); ~/.pi/agent/extensions readable read-only via
//   "sys/". The tool jail never scrubs conversation CONTEXT — a free-model orchestrator
//   still sends its session history to the provider.
//   SUBAGENT (no session file — pi creates session files only for message-bearing sessions):
//   the research sandbox folder as before (writes in <provider>/<session8>/, reads across
//   the provider folder). No session content enters a subagent's prompt (isolated by design).
//   Guardrail for extensions mode: review `git -C <workspace> diff` before
//   /reload — sandbox-written extensions are code pi would load.
const EXT_ROOT = process.env.PI_EXT_ROOT ?? join(homedir(), ".pi", "workspace");
/** Second extension location, READ-ONLY in extensions mode (prefix "sys/"): it contains the
 *  sandbox enforcer itself (tier_models.ts) — a writable jail must never contain its own jail. */
const AGENT_EXT_ROOT = join(homedir(), ".pi", "agent", "extensions");
let extMode = false;

function sessionFolder(): string {
  return join(sandboxDir, sessionTagId);
}

/** Read path: extensions mode allows ONLY root-level *.ts files — the workspace, plus the
 *  agent-dir extensions read-only via the "sys/" prefix; otherwise leading "/" means
 *  provider-root-relative, else session-folder-relative. ".." allowed but jailed to the root. */
function readPath(rel: string): string {
  if (extMode) {
    let root = EXT_ROOT;
    let rel2 = rel.replace(/^\/+/, "");
    if (rel2.startsWith("sys/")) {
      root = AGENT_EXT_ROOT;
      rel2 = rel2.slice(4);
    }
    const full = resolve(root, normalize(rel2));
    if (full !== root && !full.startsWith(root + sep)) throw new Error(`path escapes sandbox: ${rel}`);
    if (!extAllowed(full, root)) {
      throw new Error(`extensions mode: only root-level *.ts files are readable (workspace; "sys/…" for ~/.pi/agent/extensions, read-only): ${rel}`);
    }
    return full;
  }
  const base = rel.startsWith("/") ? sandboxDir : sessionFolder();
  const rel2 = rel.replace(/^\/+/, "");
  const full = resolve(base, normalize(rel2));
  if (full !== base && !full.startsWith(base + sep)) throw new Error(`path escapes sandbox: ${rel}`);
  return full;
}

/** Write path: extensions mode → root-level *.ts files of the extension workspace only; otherwise session-folder-relative only. No absolute paths, no "..". */
function writePath(rel: string): string {
  const base = extMode ? EXT_ROOT : sessionFolder();
  if (!extMode && (isAbsolute(rel) || rel.startsWith("/") || rel.split(/[\\/]/).includes(".."))) {
    throw new Error(`writes stay in the session folder, relative path only: ${rel}`);
  }
  const rel2 = rel.replace(/^\/+/, "");
  if (extMode && rel2.startsWith("sys/")) throw new Error(`sys/ extensions (sandbox infrastructure) are read-only: ${rel}`);
  const full = resolve(base, normalize(rel2));
  if (!full.startsWith(base + sep) && full !== base) throw new Error(`path escapes sandbox: ${rel}`);
  if (extMode && !extAllowed(full, EXT_ROOT)) throw new Error(`extensions mode: only root-level *.ts files are writable: ${rel}`);
  return full;
}

/** Extensions-mode allowlist: exactly the given root, exactly .ts files — no roadmaps,
 *  archive, subdirectories, node_modules, .git, backups. */
function extAllowed(full: string, root: string): boolean {
  return resolve(full, "..") === root && full.endsWith(".ts");
}

function listFiles(dir: string, prefix: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const res = await guardedFetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", accept: "text/html,*/*" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

const SANDBOX_TOOLS = ["sandbox_read", "sandbox_write", "sandbox_list", "sandbox_bash", "public_search", "public_fetch"];

export default function (pi: ExtensionAPI) {
  let sandboxed = false;
  let savedTools: string[] | null = null;

  // Subagent dispatch rows are tracked + rendered below the statusline by the
  // session-uuid-footer extension. tiers only owns the sandboxed status line.
  const status = (ctx: any) => {
    const parts: string[] = [];
    if (sandboxed) parts.push(`sandboxed · ${extMode ? "extensions → <workspace>" : sandboxDir}`);
    ctx.ui.setStatus("tiers", parts.length > 0 ? parts.join(" · ") : undefined);
  };

  let sandboxProvider: string | null = null;

  /** Jail non-EU models to the sandbox tool set, one folder per provider; restore when it leaves. */
  const applySandbox = (ctx: any) => {
    const provider = ctx.model?.provider ?? "";
    const wants = isSandboxProvider(provider) || modelSandbox.get(`${provider}/${ctx.model?.id}`) === true ? provider : null;
    // Role: main session (has a session file) → extensions jail; subagent → research folder. Subagents keep a session
    // file too (run_store.ts, resumable runs), so the depth env decides: a child must never reach extensions mode.
    const isMain = !!ctx.sessionManager?.getSessionFile?.() && Number(process.env.PI_SUBAGENT_DEPTH || 0) === 0;
    if (wants && wants !== sandboxProvider) {
      if (!sandboxProvider) savedTools = pi.getActiveTools();
      sessionTagId = String(ctx.sessionManager?.getSessionId?.() ?? process.env.PI_SESSION_ID ?? "nosession").slice(0, 8);
      sandboxDir = join(SANDBOX_ROOT, wants.replace(/[^a-z0-9-]/gi, ""));
      sandboxProvider = wants;
      sandboxed = true;
      // sandbox_bash (gondolin-sandbox extension) mounts exactly this folder in its micro-VM.
      (globalThis as { __sandboxJail?: { dir: string } }).__sandboxJail = { dir: sessionFolder() };
      pi.setActiveTools(SANDBOX_TOOLS);
      ctx.ui.notify(
        isMain
          ? `${ctx.model.name}: non-EU host, sandboxed EXTENSIONS MODE — reads+writes jailed to <workspace>/*.ts (root level only; roadmaps excluded). Session CONTEXT still goes to the provider — clean sessions only. Review git diff before /reload.`
          : `${ctx.model.name}: non-EU host, sandboxed. Writes in ${sessionFolder()}, reads across ${sandboxDir}, public web only. Everything shown to it must be non-private.`,
        "warning",
      );
    } else if (!wants && sandboxProvider) {
      pi.setActiveTools(savedTools ?? []);
      savedTools = null;
      sandboxProvider = null;
      sandboxed = false;
      delete (globalThis as { __sandboxJail?: unknown }).__sandboxJail;
    }
    // Refresh while sandboxed, so a main session that gains its first message mid-run flips too.
    if (sandboxed) extMode = isMain;
    status(ctx);
  };

  // Sandbox tools: registered always, activated only while a non-EU host is active (defaultActive false).
  pi.registerTool({
    name: "sandbox_read",
    label: "Sandbox read",
    defaultActive: false,
    description:
      "Read a sandbox file. Relative paths resolve in your session folder; paths starting with \"/\" are relative to the provider sandbox root (you may read any file there, e.g. /<session8>/notes.txt from other sessions). In extensions mode: root-level *.ts of the extension workspace, or \"sys/<file>.ts\" for the read-only ~/.pi/agent/extensions extensions.",
    parameters: Type.Object({ path: Type.String({ description: "Sandbox-relative file path" }) }),
    async execute(_id, params) {
      try {
        return { content: [{ type: "text", text: readFileSync(readPath(params.path), "utf8") }], details: undefined };
      } catch (e) {
        return { content: [{ type: "text", text: String(e) }], details: undefined, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "sandbox_write",
    label: "Sandbox write",
    defaultActive: false,
    description: "Create or overwrite a file in your session folder (a subfolder of the provider sandbox). Creates parent directories. Path is session-relative; no absolute paths or \"..\". In extensions mode: root-level *.ts of the extension workspace only — \"sys/\" and everything else are read-only.",
    parameters: Type.Object({
      path: Type.String({ description: "Sandbox-relative file path" }),
      content: Type.String({ description: "Full file content to write" }),
    }),
    async execute(_id, params) {
      try {
        const full = writePath(params.path);
        mkdirSync(sessionFolder(), { recursive: true });
        mkdirSync(resolve(full, ".."), { recursive: true });
        writeFileSync(full, params.content);
        return { content: [{ type: "text", text: `wrote ${params.path} (${params.content.length} chars)` }], details: undefined };
      } catch (e) {
        return { content: [{ type: "text", text: String(e) }], details: undefined, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "sandbox_list",
    label: "Sandbox list",
    defaultActive: false,
    description: "List the sandbox files. In extensions mode: the extension workspace's root-level *.ts, plus \"sys/<file>.ts\" for the read-only agent-dir extensions.",
    parameters: Type.Object({}),
    async execute() {
      try {
        const files = extMode
          ? [
              ...readdirSync(EXT_ROOT).filter((f) => f.endsWith(".ts")).sort(),
              ...readdirSync(AGENT_EXT_ROOT).filter((f) => f.endsWith(".ts")).sort().map((f) => `sys/${f}`),
            ]
          : listFiles(sandboxDir, "");
        return { content: [{ type: "text", text: files.length ? files.join("\n") : "(sandbox is empty)" }], details: undefined };
      } catch (e) {
        return { content: [{ type: "text", text: String(e) }], details: undefined, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "public_search",
    label: "Public search",
    defaultActive: false,
    description: "Search the public web anonymously (DuckDuckGo HTML, no cookies or account). Returns titles, URLs and snippets.",
    parameters: Type.Object({ query: Type.String({ description: "Search query" }) }),
    async execute(_id, params) {
      try {
        const html = await fetchText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(params.query)}`, 20000);
        const results: string[] = [];
        const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(html)) && results.length < 6) {
          results.push(`${results.length + 1}. ${stripHtml(m[2]).slice(0, 120)}\n   ${m[1]}`);
        }
        if (results.length === 0) return { content: [{ type: "text", text: stripHtml(html).slice(0, 2000) }], details: undefined };
        return { content: [{ type: "text", text: results.join("\n") }], details: undefined };
      } catch (e) {
        return { content: [{ type: "text", text: String(e) }], details: undefined, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "public_fetch",
    label: "Public fetch",
    defaultActive: false,
    description: "Fetch a public web page as plain text. Anonymous, no cookies or credentials. Internal hosts are refused.",
    parameters: Type.Object({ url: Type.String({ description: "Full http(s) URL" }) }),
    async execute(_id, params) {
      try {
        const text = stripHtml(await fetchText(params.url, 30000)).slice(0, 12000);
        return { content: [{ type: "text", text }], details: undefined };
      } catch (e) {
        return { content: [{ type: "text", text: String(e) }], details: undefined, isError: true };
      }
    },
  });

  // ── /<tier> [flags]: engine in tier_commands.ts (tier_query.ts); tiers.json pick/fallback is the last resort ──
  const today = () => new Date().toISOString().slice(0, 10);

  /** Detached research.py run for one provider; reports on exit via ui.notify (best effort, never throws). */
  const spawnResearchFor = (ui: any, provider: string, explicit: boolean) => {
    runDetached(PYTHON, [researchScript(), provider], (r) => {
      try {
        const msgs = recordResearchStored(provider, parseResearchOutput(r.stdout, r.code), explicit);
        for (const m of msgs) ui.notify(m, "warning");
      } catch { /* session gone or ui stale: nothing to tell */ }
    });
  };

  /** Old behaviour: tiers.json pick, then its fallback. Returns true when a model was set. */
  const legacySwitch = async (key: string, ctx: any): Promise<boolean> => {
    const tier = loadTiers()[key] as Tier | undefined;
    if (!tier || !tier.active || tier.model === null) {
      ctx.ui.notify(`Tier ${key} is inactive${tier?.note ? `: ${tier.note}` : ""}`, "warning");
      return false;
    }
    const attempts: Target[] = [{ provider: tier.provider, model: tier.model, name: tier.name ?? tier.model, host: tier.host ?? tier.provider }];
    if (tier.fallback && tier.fallback.model !== tier.model) attempts.push(tier.fallback);
    for (const [i, target] of attempts.entries()) {
      const model = ctx.modelRegistry.find(target.provider, target.model);
      if (model && (await pi.setModel(model))) {
        const tag = i === 0 ? (tier.source === "fallback" ? " [fallback]" : "") : " [fallback, pick unavailable]";
        ctx.ui.notify(`Tier ${key}: ${target.name} (${target.host})${tag}`, i === 0 ? "info" : "warning");
        return true;
      }
    }
    ctx.ui.notify(`Tier ${key}: no usable model; run the weekly review or log in to the host`, "error");
    return false;
  };

  // setModel emits model_select, so applySandbox (below) jails a free non-EU pick .
  const makeEnv = (ctx: any): CmdEnv => ({
    now: () => new Date(),
    loadInputs: loadRealInputs,
    current: () => (ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined),
    switchTo: async (provider, id, sandboxed) => {
      const m = ctx.modelRegistry.find(provider, id);
      if (m && sandboxed !== undefined) modelSandbox.set(`${provider}/${id}`, sandboxed); // before setModel: model_select reads it
      return !!m && (await pi.setModel(m));
    },
    appendChoice: (d: ChoiceData) => pi.appendEntry("tier-choice", d),
    spawnResearch: (providers, explicit) => { for (const p of providers) spawnResearchFor(ctx.ui, p, explicit); },
    freshnessDue: (providers) => claimFreshness(providers, today()),
    researchable: (p) => loadResearchSources().has(p),
    notify: (msg) => ctx.ui.notify(msg, "info"),
    // `/op <text>`: the text goes back into the input box, never sent (a stashed draft rode along and was sent); Enter sends.
    sendPrompt: (text) => { const cur = String(ctx.ui.getEditorText?.() ?? "").trim(); ctx.ui.setEditorText(cur ? `${cur}\n\n${text}` : text); },
    saveApprovals,
    isSandboxProvider,
    legacy: (tier) => legacySwitch(tier, ctx),
  });

  // Choice archive: model_select appends one line to tier-choices.jsonl. Commands set `cmdRun` so the line carries
  // their text/reasoning; no sendMessage, nothing here reaches the LLM context.
  type Change = { model: { provider: string; id: string; name?: string }; previous: { provider: string; id: string } | null };
  let cmdRun: { changes: Change[] } | null = null;
  pi.on("model_select", async (event: any) => {
    try {
      const m = event.model;
      if (!m || event.source === "restore") return;
      const change: Change = { model: m, previous: event.previousModel ? { provider: event.previousModel.provider, id: event.previousModel.id } : null };
      if (cmdRun) cmdRun.changes.push(change);
      else archiveChoice(recordFor(m, change.previous, { source: event.source === "set" ? "ctrl+l" : "model" }));
    } catch { /* archive is best effort */ }
  });
  /** Run a model-changing command; every model_select it causes is archived with the command text + outcome. */
  const logged = async (source: string, tier: string | undefined, run: () => Promise<{ status?: string; data?: { reasoning?: string[] } } | void>) => {
    const mine: { changes: Change[] } = (cmdRun = { changes: [] });
    let out: { status?: string; data?: { reasoning?: string[] } } | undefined = undefined;
    try { out = (await run()) as typeof out; /* void = undefined */ } finally {
      cmdRun = null;
      for (const [i, c] of mine.changes.entries()) {
        archiveChoice(recordFor(c.model, c.previous, { source, tier, status: out?.status ?? "ok", reasoning: i === 0 ? out?.data?.reasoning ?? [] : [] }));
      }
    }
    return out;
  };

  const guarded = async (ctx: any, label: string, run: () => Promise<unknown>) => {
    try { await run(); } catch (e) { ctx.ui.notify(`${label}: ${e instanceof Error ? e.message : String(e)}`, "error"); }
  };

  // Switch (`/op`, `/s` ...): the stash extension puts its newest own draft back into the input box, never sends it
  // (2026-11-13: the old editor watcher sent text he was still typing). Old helper submitSettledEditor stays unused.
  const switchHold = () => pi.events.emit("stash:switch-hold", {});
  const switchRelease = (bare: boolean, ok: boolean) => pi.events.emit("stash:switch-release", { send: bare && ok });

  for (const key of new Set(["v", "h", "s", "o", "f", ...Object.keys(loadTiers()).filter((k) => !k.startsWith("_"))])) {
    pi.registerCommand(key, {
      description: `Switch to tier ${key} [-eu -teu -private -zdr -green -free -buy -best -approved -known -research -vision -json -tools -fast -code -1m ->200k -<provider> -<name>; -non-<x> excludes] [text: put into the input box, Enter sends]`,
      handler: (args, ctx) => guarded(ctx, `/${key}`, async () => {
        switchHold();
        let out: Awaited<ReturnType<typeof logged>> = undefined;
        try { out = await logged(`/${key} ${String(args ?? "").trim()}`.trim(), key, () => runTierCommand(key, String(args ?? ""), makeEnv(ctx))); }
        finally { switchRelease(!String(args ?? "").trim(), out?.status === "ok"); }
      }),
    });
  }

  // /son /op /fab /hai: latest claude-bridge sonnet/opus/fable/haiku
  for (const [cmd, family] of Object.entries(CLAUDE_COMMANDS)) {
    pi.registerCommand(cmd, {
      description: `Switch to the latest Claude ${family} (claude-bridge) [text: put into the input box, Enter sends]`,
      handler: (args, ctx) => guarded(ctx, `/${cmd}`, () => {
        const available = ctx.modelRegistry.getAvailable().map((m: any) => ({ provider: m.provider, id: m.id }));
        switchHold();
        let ok = false;
        return logged(`/${cmd}`, undefined, () => runLatestClaude(family, available, makeEnv(ctx), String(args ?? "")))
          .then((out) => { ok = out?.status === "ok"; })
          .finally(() => switchRelease(!String(args ?? "").trim(), ok));
      }),
    });
  }

  // "do the task! fab" / "do the task ! s eu vision": a trailing "! <model command> [flags]" switches the model, then the task runs.
  pi.on("input", async (event: any, ctx: any) => {
    if (event.source !== "interactive") return { action: "continue" };
    const tiers = new Set(["v", "h", "s", "o", "f", ...Object.keys(loadTiers()).filter((k) => !k.startsWith("_"))]);
    const hit = parseBangModel(String(event.text ?? ""), tiers);
    if (!hit) return { action: "continue" };
    const env = { ...makeEnv(ctx), sendPrompt: undefined };
    const family = CLAUDE_COMMANDS[hit.command];
    const label = `! ${hit.command} ${hit.args}`.trim();
    const out = await logged(label, family ? undefined : hit.command, () => family
      ? runLatestClaude(family, ctx.modelRegistry.getAvailable().map((m: any) => ({ provider: m.provider, id: m.id })), env, "")
      : runTierCommand(hit.command, hit.args, env));
    return out?.status === "ok" ? { action: "transform", text: hit.text } : { action: "handled" };
  });

  // /approve [tiers] [flags] [note...] · /unapprove [same] · /neutral [same]: global, act on the current model
  for (const kind of ["approve", "unapprove", "neutral"] as const) {
    pi.registerCommand(kind, {
      description: `${kind} the current model (or a provider's models): /${kind} [provider] [v h s o f] [eu teu private zdr green] [note...]`,
      handler: (args, ctx) => guarded(ctx, `/${kind}`, () => runApprovalCommand(kind, String(args ?? ""), makeEnv(ctx))),
    });
  }

  // /choices [n]: last n model choices (default 10), newest first · /back [N]: previous model, or the model of the Nth /choices entry
  const say = (ctx: any, msg: string, level: "info" | "warning" = "info") => (ctx.mode === "tui" ? ctx.ui.notify(msg, level) : console.log(msg));
  const countArg = (args: unknown): number | undefined | null => {
    const t = String(args ?? "").trim();
    if (!t) return undefined;
    return /^\d+$/.test(t) ? Number(t) : null;
  };
  pi.registerCommand("choices", {
    description: "List the last n model choices (default 10, newest first); /back N switches to entry N",
    handler: (args, ctx) => guarded(ctx, "/choices", async () => {
      const n = countArg(args);
      if (n === null || n === 0) return say(ctx, "usage: /choices [n]", "warning");
      say(ctx, formatChoices(readChoices(n ?? 10)));
    }),
  });
  pi.registerCommand("back", {
    description: "Switch back to the previous model, or to the model of entry N in /choices",
    handler: (args, ctx) => guarded(ctx, "/back", async () => {
      const n = countArg(args);
      if (n === null) return say(ctx, "usage: /back [N] (N from /choices)", "warning");
      const t = backTarget(readChoices(Math.max(n ?? 0, 10)), ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined, n);
      const ref = t.ref;
      if (!ref) return say(ctx, t.error ?? "/back: nothing to switch to", "warning");
      const m = ctx.modelRegistry.find(ref.provider, ref.id);
      if (!m) return say(ctx, `/back: ${ref.provider}/${ref.id} is not available in pi`, "warning");
      await logged(n === undefined ? "/back" : `/back ${n}`, undefined, async () => {
        if (await pi.setModel(m)) say(ctx, `back → ${m.name ?? m.id} (${m.provider})`);
        else say(ctx, `/back: could not switch to ${ref.provider}/${ref.id}`, "warning");
      });
    }),
  });

  // Chosen line: dim, OSC 8 links. "chosen" / "found N …" expand on a mouse click (fullscreen), ctrl+o flips all entries.
  // Session entry, not context. Links keep priority over the click region (pi-tui), so the model/provider links still open.
  const flips = new ExpandFlips();
  pi.registerEntryRenderer("tier-choice", (entry, options, theme) => {
    const d = entry.data as ChoiceData | undefined;
    if (!d) return undefined;
    const text = new Text("", 0, 0);
    const view = {
      render: (width: number) => {
        text.setText(renderChoice(d, flips.effective(entry, options.expanded), { dim: (x) => theme.fg("dim", x), link: hyperlink }).join("\n"));
        return text.render(width) as string[];   // pi-tui types render() readonly; toggleMouseHandler only reads
      },
      invalidate: () => text.invalidate(),
    };
    return new MouseRegion(view, toggleMouseHandler(view.render, getOsc8LinkAtColumn, () => { flips.toggle(entry); text.invalidate(); }));
  });

  // /escalate — escalate the session model up the fallback ladder h→s→o, refusing to auto-switch
  // to the top tier f (proprietary/non-EU); the user runs /f to consent. v (Verbum) is never a
  // switch target (tool-only). Auto-revert: after escalating, the model switches back to the origin
  // automatically when the agent run ends (agent_end); `/escalate back` (or `done`) reverts sooner
  // or manually. Before switching, if loading the current context into the target would cost more
  // than €0.50 (tokens × target.cost.input/Mtok), ctx.compact() runs first on the current (cheaper)
  // model with a handover that preserves the user's key prompt verbatim and drops lengthy log/tool
  // quotes — so the expensive model gets a tight handover, not the full bloated context. Compaction
  // is fire-and-forget; the switch happens in its onComplete. Note: if the user sends their next
  // prompt while compaction is still running it could race the switch — the notice tells them to
  // wait for the "Escalate → tier" line before typing.
  let fallbackOrigin: { provider: string; model: string; name: string } | null = null;
  let revertUnsub: (() => void) | null = null;

  // Most recent user prompt text from the session entries (for the verbatim handover).
  const lastUserPrompt = (entries: unknown[]): string | null => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i] as { type?: string; message?: { role?: string; content?: unknown } };
      if (e.type !== "message" || e.message?.role !== "user") continue;
      const c = e.message.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) {
        const t = c.filter((p: any) => p && typeof p === "object" && (p as any).type === "text").map((p: any) => String((p as any).text ?? "")).join("\n");
        if (t.trim()) return t;
      }
    }
    return null;
  };

  const handoverInstructions = (lastPrompt: string | null): string => {
    const base = `Handover for a stronger model taking over this task. Keep it terse.
- Preserve the user's most recent key prompt VERBATIM — exact text, under "User prompt (verbatim):".
- Do NOT include lengthy quotes from tool results, file reads, or logs — the next model can re-fetch these. Reference files by path only, not contents.
- Keep: Goal, the verbatim user prompt, Constraints & Preferences, Key Decisions, Next Steps, Critical Context (paths and key values, not dumps).`;
    return lastPrompt && lastPrompt.trim()
      ? `${base}\n\nUser's most recent prompt to preserve verbatim:\n"""\n${lastPrompt.trim()}\n"""`
      : base;
  };

  // €0.50 gate: compact only if loading the current context into the target costs more than this.
  // cost.input is per-million; treated as EUR for the EU-hosted tiers (evroc/berget/greenpt).
  const FALLBACK_COMPACT_THRESHOLD_EUR = 0.5;

  pi.registerCommand("escalate", {
    description: "Escalate up the fallback model ladder (h→s→o, ask before f); auto-decreases when the run ends. /escalate back|done reverts sooner",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      // Manual / sooner revert: /escalate back | done. Cancels any pending auto-revert first.
      if (arg === "back" || arg === "done") {
        if (revertUnsub) { revertUnsub(); revertUnsub = null; }
        if (!fallbackOrigin) {
          ctx.ui.notify("Escalate: nothing to revert to (no escalation recorded this session).", "warning");
          return;
        }
        const model = ctx.modelRegistry.find(fallbackOrigin.provider, fallbackOrigin.model);
        if (model && (await pi.setModel(model))) {
          ctx.ui.notify(`Escalate back → ${fallbackOrigin.name}`, "info");
        } else {
          ctx.ui.notify(`Escalate back: origin ${fallbackOrigin.name} no longer resolvable.`, "error");
        }
        fallbackOrigin = null;
        return;
      }

      const tiers = loadTiers();
      // Capture the UI handle: compaction's onComplete fires after this handler returns, so we
      // hold the session-stable ui rather than the transient command ctx.
      const ui = ctx.ui;
      // v is never a switch target — the switchable ladder starts at h.
      const LADDER = ["h", "s", "o", "f"];
      const tierOf = (k: string) => tiers[k] as Tier | undefined;
      const isActive = (k: string): boolean => {
        const t = tierOf(k);
        return !!t && t.active && t.model !== null;
      };
      // Capture the pre-escalation model before any switch, to restore on revert.
      const prevModel = ctx.model
        ? { provider: ctx.model.provider, model: ctx.model.id, name: ctx.model.name ?? `${ctx.model.provider}/${ctx.model.id}` }
        : null;
      // Find the rung the session is currently on (match provider/model against the tier or its fallback host).
      const cur = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
      let curIdx = -1;
      for (let i = 0; i < LADDER.length; i++) {
        const t = tierOf(LADDER[i]);
        if (!t || !t.model) continue;
        const picks = [`${t.provider}/${t.model}`];
        if (t.fallback) picks.push(`${t.fallback.provider}/${t.fallback.model}`);
        if (picks.includes(cur)) { curIdx = i; break; }
      }
      const start = curIdx >= 0 ? curIdx + 1 : 0;

      // Arm a one-shot agent_end auto-revert to the origin model. Uses the handler's own ctx.
      const armRevert = () => {
        if (revertUnsub) revertUnsub();
        revertUnsub = pi.on("agent_end", async (_event, rctx) => {
          revertUnsub = null;
          if (!fallbackOrigin) return;
          const m = rctx.modelRegistry.find(fallbackOrigin.provider, fallbackOrigin.model);
          if (m && (await pi.setModel(m))) {
            rctx.ui.notify(`Escalate auto-decrease → ${fallbackOrigin.name}`, "info");
          } else {
            rctx.ui.notify(`Escalate auto-decrease: origin ${fallbackOrigin.name} unresolvable; staying on current model.`, "warning");
          }
          fallbackOrigin = null;
        });
      };

      for (let i = start; i < LADDER.length; i++) {
        const k = LADDER[i];
        if (k === "f") {
          ctx.ui.notify(
            " Escalate would escalate to the top tier f (proprietary/non-EU). Run /f yourself to consent — I won't auto-switch to a non-EU model.",
            "warning",
          );
          return;
        }
        if (!isActive(k)) continue;
        const t = tierOf(k)!;
        const attempts: Target[] = [{ provider: t.provider, model: t.model!, name: t.name ?? t.model!, host: t.host ?? t.provider }];
        if (t.fallback && t.fallback.model !== t.model) attempts.push(t.fallback);
        for (const target of attempts) {
          const targetModel = ctx.modelRegistry.find(target.provider, target.model);
          if (!targetModel) continue;
          // Switch + record origin + arm auto-revert. Shared by the direct and compact-then-switch paths.
          const switchAndArm = async () => {
            try {
              if (await pi.setModel(targetModel)) {
                if (!fallbackOrigin && prevModel) fallbackOrigin = prevModel;
                armRevert();
                ui.notify(
                  `Escalate → tier ${k}: ${target.name} (${target.host}) — auto-decreases when the run ends (/escalate back to decrease sooner).`,
                  "info",
                );
              } else {
                ui.notify(`Escalate → tier ${k}: switch to ${target.name} failed.`, "error");
              }
            } catch (e) {
              ui.notify(`Escalate → tier ${k}: switch failed (${String(e)}).`, "error");
            }
          };
          // Cost of loading the current context into the target model (cost.input is per-million).
          const tokens = ctx.getContextUsage()?.tokens ?? null;
          const inputPerMtok = targetModel.cost?.input ?? 0;
          const costEur = tokens != null ? (tokens / 1_000_000) * inputPerMtok : null;
          if (costEur !== null && costEur > FALLBACK_COMPACT_THRESHOLD_EUR) {
            const lastPrompt = lastUserPrompt(ctx.sessionManager.getEntries());
            ui.notify(
              `Escalate → tier ${k}: context ~${Math.round((tokens as number) / 1000)}k tokens, load ~€${costEur.toFixed(2)} > €0.50 — compacting a terse handover first, then escalating to ${target.name}…`,
              "info",
            );
            ctx.compact({
              customInstructions: handoverInstructions(lastPrompt),
              onComplete: () => { void switchAndArm(); },
              onError: (err) => {
                ui.notify(`Escalate: compaction failed (${err.message}); escalating to ${target.name} without handover.`, "warning");
                void switchAndArm();
              },
            });
            return;
          }
          await switchAndArm();
          return;
        }
        ctx.ui.notify(`Escalate → tier ${k}: no usable model; trying next rung`, "warning");
      }
      ctx.ui.notify("Escalate: already at the top EU tier (o). Run /f to consent to the non-EU top tier.", "warning");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    // Startup "Login needed for a better tier pick" notice suppressed — noisy on the clean header.
    // The info resurfaces on demand: switching to a tier that needs login (/o /s /h /f /v) notifies
    // "Tier X is inactive" / "no usable model; run the weekly review or log in to the host".
    applySandbox(ctx);
    // Known-models cache and balances: async, detached, never block startup.
    void scanKnown().catch(() => {});
    try { refreshBalancesIfDue(Date.now()); } catch { /* best effort */ }
  });

  pi.on("model_select", async (_event, ctx) => applySandbox(ctx));
  // CLI-set models (pi -p --model, subagent spawns) never fire model_select: re-check on every turn.
  pi.on("before_agent_start", async (_event, ctx) => applySandbox(ctx));
  pi.on("agent_start", async (_event, ctx) => status(ctx));

  // ── /private: privacy tiering (separate dimension from h,s,o,f) ──────────
  // Tiers (default off; sessions start off):
  //   off    anything goes
  //   on     main model + escalation target must be private (evroc, berget, infomaniak);
  //           free sandboxed subagents still allowed
  //   plus   main + escalation + subagents all private; no free/sandbox exception
  // greenpt is eu-private-green, NOT private, so excluded from /private.
  // "fallback" = the order of models the ladder walks; /escalate walks it up.
  // Example policy, edit to taste.
  const PRIVATE_PROVIDERS = new Set(["evroc", "berget", "infomaniak"]);
  const PRIVATE_CFG = join(homedir(), ".pi", "private-state.json");
  type PrivTier = "off" | "on" | "plus";
  let privTier: PrivTier = "off";
  let privSuppressing = false;
  try {
    privTier = (JSON.parse(readFileSync(PRIVATE_CFG, "utf8")).tier as PrivTier) || "off";
  } catch { /* default off */ }
  const isPrivate = (provider: string): boolean => PRIVATE_PROVIDERS.has(provider);
  // Best private-allowed model from the ladder (highest tier available).
  const bestPrivateModel = (ctx: any): any => {
    const tiers = loadTiers();
    for (const k of ["f", "o", "s", "h"]) {
      const t = (tiers as any)[k] as Tier | undefined;
      if (!t || !t.model || !t.active) continue;
      if (k === "f") continue; // f is non-EU, never private-allowed
      const attempts: Target[] = [{ provider: t.provider, model: t.model, name: t.name ?? t.model, host: t.host ?? t.provider }];
      if (t.fallback) attempts.push(t.fallback);
      for (const a of attempts) {
        if (isPrivate(a.provider)) {
          const m = ctx.modelRegistry.find(a.provider, a.model);
          if (m) return m;
        }
      }
    }
    return undefined;
  };
  pi.registerCommand("private", {
    description: "Privacy tier: /private [on | plus | off] (default off)",
    handler: async (args, ctx) => {
      const a = args.trim().toLowerCase();
      let tier: PrivTier | undefined;
      if (a === "on" || a === "") tier = "on";
      else if (a === "plus" || a === "+") tier = "plus";
      else if (a === "off") tier = "off";
      if (tier === undefined) { ctx.ui.notify("usage: /private [on | plus | off]", "warning"); return; }
      privTier = tier;
      try { mkdirSync(join(homedir(), ".pi"), { recursive: true }); writeFileSync(PRIVATE_CFG, JSON.stringify({ tier })); } catch { /* ignore */ }
      ctx.ui.notify(`/private ${tier}`, "info");
      if (tier !== "off" && ctx.model && !isPrivate(ctx.model.provider)) {
        const m = bestPrivateModel(ctx);
        if (m) { privSuppressing = true; await pi.setModel(m); ctx.ui.notify(`switched to private ${m.provider}/${m.id}`, "info"); }
      }
    },
  });
  // Enforce /private on model_select (override non-private picks) + track provider availability.
  pi.on("model_select", async (event, ctx) => {
    if (privSuppressing) { privSuppressing = false; return; }
    if (privTier === "off") return;
    const sel = event.model;
    if (sel && !isPrivate(sel.provider)) {
      const m = bestPrivateModel(ctx);
      if (m) { privSuppressing = true; await pi.setModel(m); ctx.ui.notify(`/private ${privTier}: ${sel.provider}/${sel.id} not private → ${m.provider}/${m.id}`, "warning"); }
    }
  });
  // /private plus: block non-private subagent dispatch + free/sandbox subagents.
  pi.on("tool_call", async (event, ctx) => {
    if (privTier !== "plus") return;
    const name = (event as any).toolName ?? "";
    if (!/subagent|agent/i.test(name)) return;
    if (ctx.model && isPrivate(ctx.model.provider)) return; // main is private → allow (subagent inherits)
    return { block: true, reason: `/private plus: subagent blocked (non-private model). Use /private on to allow sandboxed free subagents, or /private off.` };
  });

  // ── Auto-escalation on context fill + provider unavailable ──────────────
  // /decrease — go DOWN one tier (o→s→h). Manual; stays until you change models.
  // The complement of /escalate. /escalate's auto-revert IS the auto-decrease-back.
  pi.registerCommand("decrease", {
    description: "Switch to the next lower tier (o→s→h); stays until you change models",
    handler: async (_args, ctx) => {
      const tiers = loadTiers();
      const LADDER = ["h", "s", "o", "f"];
      const cur = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
      let curIdx = -1;
      for (let i = 0; i < LADDER.length; i++) {
        const t = (tiers as any)[LADDER[i]] as Tier | undefined;
        if (!t || !t.model) continue;
        const picks = [`${t.provider}/${t.model}`];
        if (t.fallback) picks.push(`${t.fallback.provider}/${t.fallback.model}`);
        if (picks.includes(cur)) { curIdx = i; break; }
      }
      if (curIdx <= 0) { ctx.ui.notify("Decrease: already at the lowest tier (h).", "warning"); return; }
      for (let i = curIdx - 1; i >= 0; i--) {
        const k = LADDER[i];
        const t = (tiers as any)[k] as Tier | undefined;
        if (!t || !t.model || !t.active) continue;
        const attempts: Target[] = [{ provider: t.provider, model: t.model, name: t.name ?? t.model, host: t.host ?? t.provider }];
        if (t.fallback && t.fallback.model !== t.model) attempts.push(t.fallback);
        for (const target of attempts) {
          if (privTier !== "off" && !isPrivate(target.provider)) continue;
          const m = ctx.modelRegistry.find(target.provider, target.model);
          if (m && (await pi.setModel(m))) {
            ctx.ui.notify(`Decrease → tier ${k}: ${target.name} (${target.host})`, "info");
            return;
          }
        }
      }
      ctx.ui.notify("Decrease: no lower private-allowed tier available.", "warning");
    },
  });

  // /fallback — walk the SAME-tier alternatives (primary → fallback → nonConfidential → primary).
  // NOT a tier change. Use when the initial model on this tier doesn't work.
  // Under /private, nonConfidential (non-EU) is skipped. "fallback" = same-tier alternatives.
  pi.registerCommand("fallback", {
    description: "Cycle to the next same-tier alternative model (primary → fallback → nonConfidential)",
    handler: async (_args, ctx) => {
      const tiers = loadTiers();
      const LADDER = ["h", "s", "o", "f"];
      const cur = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
      for (const k of LADDER) {
        const t = (tiers as any)[k] as Tier | undefined;
        if (!t || !t.model) continue;
        const seq: Target[] = [{ provider: t.provider, model: t.model, name: t.name ?? t.model, host: t.host ?? t.provider }];
        if (t.fallback && t.fallback.model !== t.model) seq.push(t.fallback);
        const nc = (t as any).nonConfidential as Target | undefined;
        if (nc && privTier === "off") seq.push(nc);
        const idx = seq.findIndex((s) => `${s.provider}/${s.model}` === cur);
        if (idx < 0) continue;
        const next = seq[(idx + 1) % seq.length];
        const m = ctx.modelRegistry.find(next.provider, next.model);
        if (m && (await pi.setModel(m))) {
          ctx.ui.notify(`Fallback (tier ${k}) → ${next.name} (${next.host})`, "info");
          return;
        }
        ctx.ui.notify(`Fallback (tier ${k}): ${next.name} unavailable; try /decrease or /escalate`, "warning");
        return;
      }
      ctx.ui.notify("Fallback: current model isn't on any tier; use /escalate or /decrease.", "warning");
    },
  });

  // ── Auto-escalation on context fill + provider unavailable ──────────────
  // Escalate one rung up the ladder when context is >80% full. NOT cost-based.
  // Threshold tunable via ~/.pi/escalate-threshold.json {"contextPct": 80}.
  // Auto-decreases when the run ends. If escalated ≥3× in a session, stays.
  let autoEscalateCount = 0;
  const ESC_CFG = join(homedir(), ".pi", "escalate-threshold.json");
  let escalateThresholdPct = 80;
  try { escalateThresholdPct = (JSON.parse(readFileSync(ESC_CFG, "utf8")).contextPct as number) || 80; } catch { /* default */ }

  // Trust order (example policy, edit to taste: privacy region × vendor trust).
  // Lower = more trusted. Trust is by PROVIDER (hosting region), not model origin —
  // a Chinese model served from Berget (EU) is trusted-EU; the same model served
  // from a Chinese host is lowest. So berget/moonshotai/Kimi-K3 is rank 1 (berget).
  //   1  trusted EU + Swiss   evroc, berget, infomaniak, privatemode
  //   2  other EU/EEA        greenpt, regolo, ovh, scaleway, mistral, hetzner, umans, sap, stackit, lyceum
  //   3  Claude              claude-bridge, anthropic
  //   4  OpenAI (+ US free)  openai, nvidia
  //   5  OpenRouter         openrouter
  //   6  other non-EU/non-US (default)
  //   7  Chinese hosts       z.ai, deepseek, xiaomi, moonshot (direct)
  const TRUST_RANK: Record<string, number> = {
    // 1 — trusted EU + Swiss
    "evroc": 1, "berget": 1, "infomaniak": 1, "privatemode": 1, "privatemode-ai": 1,
    // 2 — other EU/EEA
    "greenpt": 2, "regolo": 2, "regolo-ai": 2, "ovh": 2, "ovhcloud": 2, "scaleway": 2,
    "mistral": 2, "hetzner": 2, "umans": 2, "umans-ai": 2, "sap": 2, "stackit": 2, "lyceum": 2,
    // 3 — Claude (trusted more than OpenAI)
    "claude-bridge": 3, "anthropic": 3,
    // 4 — OpenAI + US free endpoints (nvidia hosts z-ai/glm but provider=nvidia=US)
    "openai": 4, "nvidia": 4,
    // 5 — OpenRouter
    "openrouter": 5,
    // 7 — Chinese hosts (lowest)
    "z.ai": 7, "z-ai": 7, "deepseek": 7, "xiaomi": 7, "moonshot": 7, "moonshotai": 7,
  };
  const trustOf = (p: string): number => TRUST_RANK[p] ?? 6; // default 6: other non-EU/non-US

  // Build the same-tier alternative sequence for a tier, ordered by trust (best first),
  // privacy-gated. Returns [primary?, fallback?, nonConfidential?] filtered + sorted.
  const sameTierAlternatives = (t: Tier | undefined, priv: "off" | "on" | "plus"): Target[] => {
    if (!t || !t.model) return [];
    const seq: Target[] = [{ provider: t.provider, model: t.model, name: t.name ?? t.model, host: t.host ?? t.provider }];
    if (t.fallback && t.fallback.model !== t.model) seq.push(t.fallback);
    const nc = (t as any).nonConfidential as Target | undefined;
    if (nc && priv === "off") seq.push(nc); // nonConfidential only when /private off
    // Privacy gate: drop non-private providers under /private on/plus.
    const gated = seq.filter((a) => priv === "off" || isPrivate(a.provider));
    // Sort by trust (ascending) but keep the current pick first if present — caller handles ordering.
    return gated.sort((a, b) => trustOf(a.provider) - trustOf(b.provider));
  };

  // Auto-fallback-then-decrease: when the current model is unavailable, FIRST walk
  // same-tier alternatives (privacy + trust order), THEN decrease to the next lower tier.
  // This is the user's rule: "if f doesn't work it decreases to o BUT ONLY after it has
  // checked for fallbacks/alternatives on the same tier appropriate for that privacy tier."
  const autoFallbackThenDecrease = async (ctx: any, reason: string): Promise<void> => {
    if (fallbackOrigin) return; // already switched this run
    const tiers = loadTiers();
    const LADDER = ["h", "s", "o", "f"];
    const cur = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    // Find the current tier.
    let curTier: string | null = null;
    for (const k of LADDER) {
      const t = (tiers as any)[k] as Tier | undefined;
      if (!t || !t.model) continue;
      const picks = [`${t.provider}/${t.model}`];
      if (t.fallback) picks.push(`${t.fallback.provider}/${t.fallback.model}`);
      const nc = (t as any).nonConfidential as Target | undefined;
      if (nc) picks.push(`${nc.provider}/${nc.model}`);
      if (picks.includes(cur)) { curTier = k; break; }
    }
    if (!curTier) return;
    // 1. Same-tier alternatives (trust-ordered, privacy-gated), excluding the current model.
    const alts = sameTierAlternatives((tiers as any)[curTier] as Tier | undefined, privTier)
      .filter((a) => `${a.provider}/${a.model}` !== cur);
    for (const target of alts) {
      const m = ctx.modelRegistry.find(target.provider, target.model);
      if (!m) continue;
      if (await pi.setModel(m)) {
        if (!fallbackOrigin && ctx.model) fallbackOrigin = { provider: ctx.model.provider, model: ctx.model.id, name: ctx.model.name ?? cur };
        ctx.ui.notify(`↬ auto-fallback (tier ${curTier}) → ${target.name} (${reason})`, "info");
        // arm auto-decrease-back to origin
        if (revertUnsub) revertUnsub();
        const origin = fallbackOrigin;
        revertUnsub = pi.on("agent_end", async (_e, rctx) => {
          revertUnsub = null;
          if (!origin) return;
          const om = rctx.modelRegistry.find(origin.provider, origin.model);
          if (om && (await pi.setModel(om))) rctx.ui.notify(`↓ auto-decrease → ${origin.name}`, "info");
          else rctx.ui.notify(`↓ auto-decrease: ${origin.name} unresolvable; staying`, "warning");
          fallbackOrigin = null;
        });
        return;
      }
    }
    // 2. Same-tier alternatives exhausted → decrease one tier.
    const curIdx = LADDER.indexOf(curTier);
    for (let i = curIdx - 1; i >= 0; i--) {
      const k = LADDER[i];
      const t = (tiers as any)[k] as Tier | undefined;
      if (!t || !t.model || !t.active) continue;
      const downAlts = sameTierAlternatives(t, privTier);
      for (const target of downAlts) {
        const m = ctx.modelRegistry.find(target.provider, target.model);
        if (!m) continue;
        if (await pi.setModel(m)) {
          if (!fallbackOrigin && ctx.model) fallbackOrigin = { provider: ctx.model.provider, model: ctx.model.id, name: ctx.model.name ?? cur };
          ctx.ui.notify(`↓ auto-decrease → tier ${k}: ${target.name} (${reason})`, "info");
          // arm auto-decrease-back
          if (revertUnsub) revertUnsub();
          const origin = fallbackOrigin;
          revertUnsub = pi.on("agent_end", async (_e, rctx) => {
            revertUnsub = null;
            if (!origin) return;
            const om = rctx.modelRegistry.find(origin.provider, origin.model);
            if (om && (await pi.setModel(om))) rctx.ui.notify(`↓ auto-decrease → ${origin.name}`, "info");
            else rctx.ui.notify(`↓ auto-decrease: ${origin.name} unresolvable; staying`, "warning");
            fallbackOrigin = null;
          });
          return;
        }
      }
    }
    ctx.ui.notify(`auto-fallback: no same-tier alternative or lower tier available (${reason})`, "warning");
  };

  const autoEscalateOneRung = async (ctx: any, reason: string): Promise<void> => {
    if (fallbackOrigin) return; // already escalated
    const tiers = loadTiers();
    const LADDER = ["h", "s", "o", "f"];
    const cur = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    let curIdx = -1;
    for (let i = 0; i < LADDER.length; i++) {
      const t = (tiers as any)[LADDER[i]] as Tier | undefined;
      if (!t || !t.model) continue;
      const picks = [`${t.provider}/${t.model}`];
      if (t.fallback) picks.push(`${t.fallback.provider}/${t.fallback.model}`);
      if (picks.includes(cur)) { curIdx = i; break; }
    }
    const start = curIdx >= 0 ? curIdx + 1 : 0;
    for (let i = start; i < LADDER.length; i++) {
      const k = LADDER[i];
      if (k === "f") return; // never auto-escalate to f (non-EU); user runs /escalate or /f
      const t = (tiers as any)[k] as Tier | undefined;
      if (!t || !t.model || !t.active) continue;
      const attempts: Target[] = [{ provider: t.provider, model: t.model, name: t.name ?? t.model, host: t.host ?? t.provider }];
      if (t.fallback && t.fallback.model !== t.model) attempts.push(t.fallback);
      for (const target of attempts) {
        if (privTier !== "off" && !isPrivate(target.provider)) continue; // /private gate
        const m = ctx.modelRegistry.find(target.provider, target.model);
        if (!m) continue; // provider unavailable → next
        if (await pi.setModel(m)) {
          if (!fallbackOrigin && ctx.model) fallbackOrigin = { provider: ctx.model.provider, model: ctx.model.id, name: ctx.model.name ?? cur };
          autoEscalateCount++;
          ctx.ui.notify(`↑ auto-escalated to ${target.name} (${reason})`, "info");
          // arm auto-revert unless 3× escalated (then stay)
          if (autoEscalateCount < 3) {
            if (revertUnsub) revertUnsub();
            const origin = fallbackOrigin;
            revertUnsub = pi.on("agent_end", async (_e, rctx) => {
              revertUnsub = null;
              if (!origin) return;
              const om = rctx.modelRegistry.find(origin.provider, origin.model);
              if (om && (await pi.setModel(om))) rctx.ui.notify(`↓ auto-decrease → ${origin.name}`, "info");
              else rctx.ui.notify(`↓ auto-decrease: ${origin.name} unresolvable; staying`, "warning");
              fallbackOrigin = null;
            });
          } else {
            ctx.ui.notify(`staying on higher tier (${autoEscalateCount}× escalated)`, "info");
          }
          return;
        }
      }
    }
  };
  // Check on each turn end: context fill + provider availability.
  pi.on("turn_end", async (_event, ctx) => {
    const usage = ctx.getContextUsage?.();
    const pct = usage && typeof usage.percent === "number" ? usage.percent : (usage && usage.tokens && usage.contextWindow ? (usage.tokens / usage.contextWindow) * 100 : 0);
    if (pct >= escalateThresholdPct) {
      await autoEscalateOneRung(ctx, `context ${Math.round(pct)}% ≥ ${escalateThresholdPct}%`);
      return;
    }
    // Provider unavailable: current model not resolvable → first try same-tier
    // fallbacks (privacy + trust order), then decrease. NOT escalate-up.
    if (ctx.model && !ctx.modelRegistry.find(ctx.model.provider, ctx.model.id)) {
      await autoFallbackThenDecrease(ctx, `provider ${ctx.model.provider} unavailable`);
    }
  });
}
