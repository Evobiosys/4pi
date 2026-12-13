// Window title + auto session name (mechanical, zero model cost).
// Session name  = the SesPrio statusline body = "<context>, <sub-context>: <step>"
//   composed from the `#active` line of the per-session roadmaps/companion_<sid>.md (context, sub, step)
//   — exactly what the SesPrio statusline shows
//   ("ctx, sub: step"; sub-only keeps its leading comma; bare step → ":step").
// Window title  = <session name> | pi - <uuid-firstword> - <folder>
// The name auto-updates when the roadmap's #active line changes (outliner edit / external edit /
// LLM field fill) via file watchers, and on agent_settled. /title <text> sets a manual override.
// Zero model tokens: no LLM — name is read from the per-session roadmap file.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFile, writeFile, mkdir, readdir, rename } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileP = promisify(execFile);
import { watch } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { readTail, companionPath } from "./roadmap_blocks.ts";
import { fallbackName } from "./session_fallback_name.ts";
import { readCosMark } from "./cos_mark.ts";
import { dueAt, makeLabel, readStored, writeStored, userPrompts } from "./session_label.ts";

const sessionKey = (id: string): string => /^pi\d{6}/.test(id) ? id : (id || "session").split("-")[0].slice(0, 8);   // time ids (pi261015_1227[SS]) are their own key; legacy UUIDs keep the first 8 chars
export default function (pi: ExtensionAPI) {
  let manualTitle: string | null = null;
  let topicLabel = "", labelBusy = false;
  let spinTimer: NodeJS.Timeout | undefined, spinPhase = 0, spinCtx: any, spinName = "";   // ◐/◑ alternate on the terminal title only (setSessionName would append a session entry per tick)
  let working = false;   // agent turn running → "◐ " leads the window title (like Claude Code)
  let asking = false;    // question box open, waiting for Jakob → "? " leads the spinner (visible in Mission Control / tray)
  let bgWork = false;    // a real background task runs: it holds a marker file in /tmp/pi-bg-work/<session id>/ (task: `touch` it at start, `rm` it at the end)
  const spinning = () => bgWork || (!asking && working);   // a waiting question suspends the turn: moon only if background work runs
  const moon = () => spinning() ? (spinPhase ? "◑ " : "◐ ") : "";
  const lead = () => flag() + moon();
  let decision = false;  // last reply has a ❗ decision line and no question box → red "❗ " takes the place of "❓ "
  let action = false;    // last reply has a ❕ action line (e.g. a sudo command) → white "❕ "
  let handingOver = false;  // /handover writer runs → "⏳ " replaces ❗/❕/❓
  let autoArmed = false;    // quota-resume armed (session limit hit, auto-continue scheduled) → "⏰ " leads the title
  let waitingJobs = false;  // wait-job extension: a tracked background job runs → "🕰️ " (⏳ is taken by the handover writer)
  const flag = () => autoArmed ? "⏰ " : handingOver ? "⏳ " : waitingJobs ? "🕰️ " : asking ? "❓ " : decision ? "❗ " : action && !working ? "❕ " : "";   // ❕ only while idle
  const scanReply = (txt: string) => { decision = /^\s*(?:- )?❗/m.test(txt); if (!decision && /^\s*(?:- )?❕/m.test(txt)) action = true; };   // ❕ is sticky: only a done-confirmation clears it
  const replyText = (m: any): string => typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c: any) => c.text ?? "").join("\n");
  const bang = () => "";
  let roadmapFile = "";
  let legacyCurstep = "", legacySesprio = "";   // pre-unification files: read only until theonething migrates them into the roadmap
  const watchers: ReturnType<typeof watch>[] = [];
  let watchTimer: NodeJS.Timeout | undefined;

  function folderTitle(ctx: any): string {
    try { return basename(ctx.cwd) || ""; } catch { return ""; }
  }
  function uuidFirstWord(ctx: any): string {
    let sid = ""; try { sid = (ctx.sessionManager?.getSessionId?.() || ""); } catch { /* stale ctx after reload */ } sid = sid || process.env.PI_SESSION_ID || "";
    if (/^pi\d{6}/.test(sid)) return sid;
    const dash = sid.indexOf("-");
    return dash > 0 ? sid.slice(0, dash) : sid.slice(0, 8);
  }
  /** context / sub / step from the roadmap's #active line (legacy sesprio_/curstep_ files while not yet migrated). */
  async function sesState(): Promise<{ ctx: string; sub: string; step: string }> {
    try { const t = readTail(await readFile(roadmapFile, "utf8")); if (t.context || t.sub || t.step) return { ctx: t.context, sub: t.sub, step: t.step }; } catch { /* no roadmap yet */ }
    const strip = (l: string | undefined) => (l ?? "").trim().replace(/^- \[[ xX]\]\s?/, "").trim();
    const lines = (await readFile(legacySesprio, "utf8").catch(() => "")).split("\n");
    return { ctx: strip(lines[0]), sub: strip(lines[1]), step: ((await readFile(legacyCurstep, "utf8").catch(() => "")).split("\n")[0] ?? "").trim() };
  }
  // compose exactly like the SesPrio statusline body: "ctx, sub: step" — sub-only keeps its leading
  // comma (", sub: step"), bare step gets the empty-slots colon (":step"), all-empty → "".
  function composeTitle(ctxLine: string, subLine: string, step: string): string {
    let s = "";
    if (ctxLine) s += ctxLine;
    if (subLine) s += `, ${subLine}`;
    if (step) { s += s ? ": " : ""; s += step; }   // step only: no symbol
    else if (s) s += ":";                          // context (+sub) only: closed with ":"
    return s.trim().slice(0, 80);
  }
  // pending 1Prio/SesPrio suggestion (theonething writes it as `sug` into roadmap-pid/<pid>.json) → " → ctx \"…\"" suffix,
  // so the title, the broadcast overlay and Jarvis (title / session-name readers) show it without opening the view.
  const PID_JSON = join(homedir(), ".pi", "agent", "roadmap-pid", `${process.pid}.json`);
  async function sugRaw(): Promise<string> {
    try { const sug = JSON.parse(await readFile(PID_JSON, "utf8")).sug; return sug ? String(sug) : ""; } catch { return ""; }
  }
  // the declared 1Prio session (exact id in ~/.claude/1prio-session; bare hex prefix only for legacy uuid ids) leads its name with "[x] " → visible in the resume list
  const PRIO_FILE = join(homedir(), ".claude", "1prio-session");
  async function isDeclared(ctx: any): Promise<boolean> {
    let me = ""; try { me = ctx.sessionManager?.getSessionId?.() || ""; } catch { /* stale ctx */ } me = me || process.env.PI_SESSION_ID || "";
    const id = (await readFile(PRIO_FILE, "utf8").catch(() => "")).trim();
    return !!me && id.length >= 8 && (me === id || (/^[0-9a-f]{8,}$/i.test(id) && me.startsWith(id)));
  }
  const COS_HOLONS = join(homedir(), ".pi", "state", "cos", "holons.json");
  const FOCUS_FILE = join(homedir(), ".claude", "focus.txt");
  const SHOWN_FILE = join(homedir(), ".claude", "focus-shown.txt");
  async function nameFor(ctx?: any): Promise<string> {
    const declared = !!ctx && await isDeclared(ctx);
    let me = ""; try { me = ctx?.sessionManager?.getSessionId?.() || ""; } catch { /* stale ctx */ }
    const mark = (declared ? "[x] " : "") + readCosMark(COS_HOLONS, me || process.env.PI_SESSION_ID || "");   // ◇<holon> = project CoS (not global), shown in the resume list
    if (manualTitle) return mark + manualTitle;
    if (declared) {   // 1Prio session: the title follows the one thing (line 1 of focus.txt)
      const lines = (await readFile(FOCUS_FILE, "utf8").catch(() => "")).split("\n");
      const shown = ((await readFile(SHOWN_FILE, "utf8").catch(() => "")).split("\n")[0] ?? "").trim();   // the visible 1Prio (picked with ⏎), while still in focus.txt
      const focus = (shown && lines.some(l => l.trim() === shown) ? shown : (lines[0] ?? "").trim()).slice(0, 80);
      if (focus) return mark + focus;
    }
    const st = await sesState(); const { sub, step } = st;
    const c = st.ctx || topicLabel;   // no SesPrio context: the session's own topic label (pc24/Haiku, set below)
    // the title starts with exactly what the statusline body shows; every pending suggestion trails as a suffix (the statusline draws it right-aligned after the body)
    const sug = await sugRaw();
    const base = composeTitle(c, sub, step) + (sug ? ` → ${sug.slice(0, 50)}` : "");
    if (base) return mark + base;
    // nothing in SesPrio: never leave the /resume list blank; first prompt + session id keep the session recognisable
    try {
      const sid = uuidFirstWord(ctx), entries = ctx.sessionManager?.getEntries?.() ?? ctx.sessionManager?.getBranch?.() ?? [];
      return mark + fallbackName(entries, sid, folderTitle(ctx));
    } catch { return mark.trim(); }
  }
  // "<ctx, sub: step> | pi - <sid> - <folder>": the session name leads so truncated tabs stay readable; sid + folder trail for matchers
  function titleOf(ctx: any, shown: string): string {
    const tail = [uuidFirstWord(ctx), folderTitle(ctx)].filter(Boolean).join(" - ");
    return (shown ? shown + " | pi" : "pi") + (tail ? " - " + tail : "");
  }
  async function apply(ctx: any) {
    const name = await nameFor(ctx);
    // pi rewrites the terminal title ("π - <session name> - <folder>") on every session-name change, so the ◐ lives
    // in the session NAME (right before it); our own title is set after, for the uuid-led form.
    const mark = flag() + (spinning() ? "◐ " : "");
    const shown = name ? mark + name : mark.trim();
    const win = bang() + titleOf(ctx, shown);
    // only on a CHANGE: every setSessionName appends a session_info entry, and apply() runs every few seconds
    // (idle sessions had grown by ~50,000 identical entries, 35 MB; found 2026-11-28)
    if (shown) try { if (pi.getSessionName() !== shown) pi.setSessionName(shown); } catch {}
    spinName = name;
    // a stale ctx (after reload/session replacement, or a subagent process shutting down) throws on .ui access
    try {
      ctx.ui?.setTitle?.(working || asking || decision || action || handingOver || autoArmed || waitingJobs ? bang() + titleOf(ctx, lead() + name) : win);
      ctx.ui?.setStatus?.("session-title", undefined);
    } catch {}
  }
  function stopWatch() { for (const w of watchers) { try { w.close(); } catch {} } watchers.length = 0; if (watchTimer) { clearInterval(watchTimer); watchTimer = undefined; } }
  function startWatch(ctx: any) {
    stopWatch();
    let deb: NodeJS.Timeout | undefined;
    const trigger = () => { if (deb) return; deb = setTimeout(() => { deb = undefined; apply(ctx).catch(() => {}); }, 120); };
    try {   // the #active line changes inside the roadmap file → retitle
      const base = roadmapFile.split("/").pop() || "";
      const w = watch(join(roadmapFile, ".."), { recursive: false }, (_e, n) => { if (n === base) trigger(); });
      if (w) { w.unref?.(); watchers.push(w); }   // never keep a print-mode (-p) or subagent process alive
      const w3 = watch(join(PRIO_FILE, ".."), { recursive: false }, (_e, n) => { if (n === "1prio-session" || n === "focus.txt" || n === "focus-shown.txt") trigger(); });   // declaration / focus changes → re-title
      if (w3) { w3.unref?.(); watchers.push(w3); }   // never keep a print-mode (-p) or subagent process alive
      const pidBase = basename(PID_JSON);   // the suggestion slot changes → retitle
      const w2 = watch(join(PID_JSON, ".."), { recursive: false }, (_e, n) => { if (n === pidBase) trigger(); });
      if (w2) { w2.unref?.(); watchers.push(w2); }   // never keep a print-mode (-p) or subagent process alive
    } catch { /* ignore */ }
    // fs.watch can drop events (editor rename-swaps, long sessions): a 1 s poll of the composed name is the backstop
    let last = "";
    watchTimer = setInterval(() => {
      readdir(join("/tmp", "pi-bg-work", uuidFirstWord(ctx))).then((f) => f.length > 0, () => false).then((on) => {
        if (on === bgWork) return;
        bgWork = on; if (on) startSpin(ctx); else if (!working) { stopSpin(); spinPhase = 0; }
        apply(ctx).catch(() => {});
      });
      nameFor(ctx).then((n) => { if (n !== last) { last = n; trigger(); } }).catch(() => {}); }, 1000);
    watchTimer.unref?.();
  }

  /** tty → session id, so ask_ready.sh can name the pi session behind a Claude subagent's popup (its own env carries a foreign id). */
  function registerTty(ctx: any) {
    try {
      const sid = ctx.sessionManager?.getSessionId?.() || "";
      execFile("ps", ["-o", "tty=", "-p", String(process.pid)], async (_e, out) => {
        const tty = (out ?? "").trim();
        if (!tty || tty === "??" || !sid) return;
        const dir = join(homedir(), ".pi", "tty-sessions");
        await mkdir(dir, { recursive: true }).catch(() => {});
        await writeFile(join(dir, tty), sid).catch(() => {});
      });
    } catch { /* stale ctx */ }
  }
  pi.on("session_start", async (_e, ctx) => {
    manualTitle = null;
    const sid = sessionKey(ctx.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || "session");
    topicLabel = readStored(sid).label;
    roadmapFile = companionPath(join(ctx.cwd, "roadmaps"), sid);
    legacyCurstep = join(ctx.cwd, "roadmaps", `curstep_${sid}.txt`);
    legacySesprio = join(ctx.cwd, "roadmaps", `sesprio_${sid}.md`);
    try { await mkdir(join(roadmapFile, ".."), { recursive: true }); } catch { /* ignore */ }
    registerTty(ctx);
    await apply(ctx); startWatch(ctx);
  });
  function stopSpin() { if (spinTimer) { clearInterval(spinTimer); spinTimer = undefined; } spinCtx = undefined; }
  function startSpin(ctx: any) {
    stopSpin(); spinCtx = ctx;
    spinTimer = setInterval(() => {
      try {
        spinPhase ^= 1;
        const c = spinCtx; if (!c) return stopSpin();
        c.ui.setTitle(bang() + titleOf(c, lead() + spinName));
      } catch { stopSpin(); }   // stale ctx after reload/new: stop quietly
    }, 700);
    spinTimer.unref?.();
  }
  pi.on("agent_start", async (_e, ctx) => { working = true; decision = false; try { await apply(ctx); startSpin(ctx); } catch { stopSpin(); } });
  let lastCtx: any;
  pi.on("session_start", (_e, ctx) => {   // a /reload re-creates this module: recover the flag from the last assistant message
    lastCtx = ctx;
    try {
      const msgs = ctx.sessionManager.getBranch().filter((x: any) => x.type === "message" && x.message?.role === "assistant");
      const lastMsg = (msgs[msgs.length - 1] as any)?.message;
      if (lastMsg) scanReply(replyText(lastMsg));
    } catch { /* fresh session */ }
    apply(ctx).catch(() => {});
  });
  pi.events.on("quota-resume:state", (d: any) => { autoArmed = !!d?.armed; if (lastCtx) apply(lastCtx).catch(() => {}); });
  pi.events.on("wait-job:state", (d: any) => { waitingJobs = (d?.waiting ?? 0) > 0; if (lastCtx) apply(lastCtx).catch(() => {}); });
  pi.events.on("handover:state", (d: any) => { handingOver = !!d?.writing; if (lastCtx) apply(lastCtx).catch(() => {}); });
  pi.events.on("question:state", (d: any) => { asking = !!d?.open;  if (bgWork && lastCtx) startSpin(lastCtx); if (lastCtx) apply(lastCtx).catch(() => {}); });   // question tool box open/closed in THIS session
  pi.on("agent_end", (e: any) => {
    try {
      const last = [...(e.messages ?? [])].reverse().find((m: any) => m.role === "assistant");
      scanReply(replyText(last));
    } catch { decision = false; }
  });
  pi.on("input", async (e: any, ctx) => {   // Jakob confirms the action ("done", "erledigt", "did it", "ran it") → ❕ clears
    if (action && /\b(done|erledigt|did it|ran it|finished)\b/i.test(String(e?.text ?? ""))) { action = false; await apply(ctx).catch(() => {}); }
    return { action: "continue" };
  });
  async function refreshLabel(ctx: any) {
    if (labelBusy) return;
    try {
      const sid = sessionKey(ctx.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || "session");
      const stored = readStored(sid); if (stored.label && !topicLabel) topicLabel = stored.label;
      const prompts = userPrompts(ctx.sessionManager?.getEntries?.() ?? ctx.sessionManager?.getBranch?.() ?? []);
      const at = dueAt(prompts.length, stored.at); if (at === undefined) return;
      labelBusy = true;
      const l = await makeLabel(prompts);
      if (l) { topicLabel = l; writeStored(sid, l, at); await apply(ctx); }
    } catch { /* stale ctx */ } finally { labelBusy = false; }
  }
  // no UI (pi -p, every subagent process): no title to label, and the pc24/Haiku call (up to 85 s) held the process open after its answer
  pi.on("agent_settled", async (_e, ctx) => { if (ctx.hasUI) void refreshLabel(ctx); working = false; if (!bgWork) asking = false; stopSpin(); spinPhase = 0; await apply(ctx).catch(() => {}); if (bgWork) startSpin(ctx); });
  // The resume list shows the saved session NAME, so a "◐ " saved while working must not outlive the work. On shutdown clean
  // our own name; at startup strip stale "◐ " from every session file whose pi process is gone (crash / kill mid-turn).
  pi.on("session_shutdown", () => { stopWatch(); stopSpin(); if (working || asking) { working = asking = false; if (spinName) try { pi.setSessionName(spinName); } catch { /* stale */ } } });
  async function liveSessionIds(): Promise<Set<string>> {
    const ids = new Set<string>(), dir = join(homedir(), ".pi", "agent", "roadmap-pid");
    for (const f of await readdir(dir).catch(() => [] as string[])) {
      try { const j = JSON.parse(await readFile(join(dir, f), "utf8")); process.kill(parseInt(f, 10), 0); if (j.fullSessionId) ids.add(j.fullSessionId); if (j.sessionId) ids.add(j.sessionId); } catch { /* dead pid */ }
    }
    return ids;
  }
  async function sweepStaleSpinner(): Promise<void> {
    try {
      const root = join(homedir(), ".pi", "agent", "sessions");
      // only logs touched in the last 3 days (a crashed ◐ is recent): a full grep -r read 3.2 GB / 1,233 logs at every start (2026-12-13)
      const { stdout } = await execFileP("find", [root, "-name", "*.jsonl", "-mtime", "-3", "-exec", "grep", "-lE", '"name":"(◐|❓|❗|❕)', "{}", "+"], { maxBuffer: 8 << 20, timeout: 20_000 }).catch(() => ({ stdout: "" }));
      const live = await liveSessionIds();
      for (const f of stdout.split("\n").filter(Boolean)) {
        const id = basename(f).replace(/\.jsonl$/, "").replace(/^[^_]*_/, "");
        if (live.has(id) || [...live].some(l => id.startsWith(l))) continue;
        const txt = await readFile(f, "utf8"); const out = txt.replace(/("name":")(?:[❓❗❕] )?◐? ?/g, "$1");
        if (out !== txt) { await writeFile(f + ".tmp", out, "utf8"); await rename(f + ".tmp", f); }
      }
    } catch { /* best-effort */ }
  }
  pi.on("session_start", (_e, ctx) => { if (ctx.hasUI && !Number(process.env.PI_SUBAGENT_DEPTH || 0)) void sweepStaleSpinner(); });   // never in pi -p / subagent processes: it held them open after their answer

  pi.registerCommand("title", {
    description: "Set/show the session + window title. /title [<new title>]",
    handler: async (args, ctx) => {
      const a = args.trim();
      if (a) {
        manualTitle = a.slice(0, 60);
        ctx.ui.notify(`title: ${manualTitle}`, "info");
      } else {
        ctx.ui.notify(await nameFor(ctx), "info");
      }
      await apply(ctx);
    },
  });
}
