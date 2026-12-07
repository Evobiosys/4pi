/**
 * /done — run a prompt to completion, then rename the session "done_…", exit pi and close its own
 * Terminal window (matched by tty, never "the front window").
 *
 * Usage: /done                          idle: close now (session must have a name, no open item);
 *                                       mid-run (steering): close once the run settled successfully
 *        /done <prompt…>                send <prompt> as a normal user message; close only after the
 *                                       run settled successfully (not aborted, no error, no open ❗ ❕ ❓
 *                                       item in the reply; a ❕ line that only asks for /rel or /reload
 *                                       does not count); otherwise the session stays open
 *        /done [name] --do <words…>     run the shell command <words…> first; close only if it exits 0
 *                                       AND the last reply holds no open ❗ ❕ ❓ item
 *
 * Whenever /done has work to wait for (prompt, mid-run, --do) the window is minimized like ⌘M; an
 * immediate close skips that.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
/** pi runs as an rpc child (e.g. of a voice front end): /done must not shut that child down. Kept local so this file stands alone. */
const isRpcMode = (argv: readonly string[]): boolean => argv.some((a, i) => a === "--mode" && argv[i + 1] === "rpc");

const PREFIX = "done_";
const FLAG = /(?:^|\s)--do(?:\s+|$)/;
const OPEN_LINE = /^\s*[-*>\s]*(❗|❕|❓)\s*(.*)$/;
const HEADING = /^[*_\s]*(actions for you|decisions needed)\b/i;
const RELOAD_ONLY = /\/(rel|reload)\b/;

/** Open ❗/❕/❓ item in a reply. Block headings and ❕ lines that only ask for a /rel or /reload do not count (the session closes anyway). */
export function hasOpenItem(text: string): boolean {
  return text.split("\n").some((line) => {
    const m = OPEN_LINE.exec(line);
    if (!m) return false;
    if (HEADING.test(m[2])) return false;
    return !(m[1] === "❕" && RELOAD_ONLY.test(m[2]));
  });
}

export function lastAssistant(entries: readonly any[]): any {
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i]?.type === "message" ? entries[i].message : undefined;
    if (m?.role === "assistant") return m;
  }
  return undefined;
}

export function textOf(m: any): string {
  const c = m?.content;
  return typeof c === "string" ? c : (c ?? []).map((p: any) => (p?.type === "text" ? p.text : "")).join("\n");
}

function runShell(command: string, cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn("/bin/zsh", ["-lc", command], { cwd });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => resolve({ code: 1, out: String(e) }));
    p.on("close", (code) => resolve({ code: code ?? 1, out: out.trim().split("\n").slice(-3).join("\n") }));
  });
}

/** tty of this pi process, e.g. "ttys004"; "" when unknown. */
function ownTty(): string {
  try {
    const t = execFileSync("ps", ["-o", "tty=", "-p", String(process.pid)], { encoding: "utf8" }).trim();
    return /^ttys\d+$/.test(t) ? t : "";
  } catch {
    return "";
  }
}

/** After pi exited, close the Terminal window whose tab tty matches (identity); no match → leave it. */
function closeWindowOfTty(tty: string): void {
  if (!tty) return;
  const script = `
    while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done
    sleep 0.3
    osascript -e 'tell application "Terminal"
      repeat with w in windows
        repeat with t in tabs of w
          if tty of t is "/dev/${tty}" then
            if (count of tabs of w) > 1 then
              close t
            else
              close w
            end if
            return
          end if
        end repeat
      end repeat
    end tell' >/dev/null 2>&1`;
  spawn("/bin/zsh", ["-c", script], { detached: true, stdio: "ignore" }).unref();
}

/** Terminal tab background before any /done tint (read once, so tints set absolute values and never stack). */
let origColor: [number, number, number] | undefined;
/** Tint this session's Terminal tab part-way toward light grey: 0.5 = done (same mix as a demoted 1Prio session in prio_background.ts), 0.25 = /done cancelled (between regular and done). Idempotent per level; failures silent. */
function tintTabOfTty(tty: string, fraction: number): void {
  if (!tty) return;
  const find = `tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is "/dev/${tty}" then
          %BODY%
        end if
      end repeat
    end repeat
  end tell`;
  if (!origColor) {
    const r = spawnSync("osascript", ["-e", find.replace("%BODY%", 'set c to background color of t\n return ((item 1 of c) as text) & "," & ((item 2 of c) as text) & "," & ((item 3 of c) as text)')], { encoding: "utf8" });
    const v = (r.stdout || "").trim().split(",").map(Number);
    if (v.length !== 3 || v.some((n) => !Number.isFinite(n))) return;
    origColor = [v[0], v[1], v[2]];
  }
  const [r, g, b] = origColor.map((c) => Math.round(c + (16000 - c) * fraction));
  spawnSync("osascript", ["-e", find.replace("%BODY%", `set background color of t to {${r}, ${g}, ${b}}\n return`)], { encoding: "utf8" });
}
const greyTabOfTty = (tty: string): void => tintTabOfTty(tty, 0.5);

/**
 * /done that has real work to wait for: minimize this session's Terminal window like ⌘M does
 * (Hammerspoon stageMinimize.minimizeToDock, pill included). Window found by tty identity; any
 * failure is silent and leaves the window as it is. Not called when /done closes at once.
 */
function minimizeWindowOfTty(tty: string): void {
  if (!tty) return;
  greyTabOfTty(tty);
  const script = `
    id=$(osascript -e 'tell application "Terminal"
      repeat with w in windows
        repeat with t in tabs of w
          if tty of t is "/dev/${tty}" then return id of w
        end repeat
      end repeat
    end tell' 2>/dev/null)
    [[ "$id" == <-> ]] && /opt/homebrew/bin/hs -c "local w = hs.window.get($id); if w and stageMinimize then stageMinimize.minimizeToDock(w, '⌘M') end" >/dev/null 2>&1`;
  spawn("/bin/zsh", ["-c", script], { detached: true, stdio: "ignore" }).unref();
}

function nameFromPrompt(prompt: string): string {
  return prompt.split(/\s+/).slice(0, 4).join("_").replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 40) || "session";
}

export default function (pi: ExtensionAPI) {
  let armed = false;
  /** Last reply that blocked a close; a repeated /done on the same reply overrides the block. */
  let blockedOn: unknown;
  /** Re-runs the blocked /done; fired by ⌥⏎ on an empty input box. Cleared once the block is overridden or input resumes. */
  let override: (() => void) | undefined;
  /** Cancels a pending (armed) /done; set while /done waits for a run to finish. */
  let disarm: (() => void) | undefined;
  let tui: { scrollToBottom?: () => void } | undefined;
  /** Block warning: jump the transcript to the end so the warning and the open items stay visible. */
  const warn = (ctx: any, msg: string, rerun: () => void) => {
    override = rerun;
    ctx.ui.notify(msg, "warning");
    try { tui?.scrollToBottom?.(); } catch { /* stale tui */ }
  };
  const blocked = (entries: readonly any[]): boolean => {
    const last = lastAssistant(entries);
    if (!hasOpenItem(textOf(last))) return false;
    if (blockedOn === last) return false;
    blockedOn = last;
    return true;
  };

  /** Real session name: status glyph (◐ …) stripped; glyph-only name falls back to the last real name, then the session id from the file name. */
  const cleanBase = (base: string, ctx: any): string => {
    const strip = (n: string) => n.replace(/^[^\p{L}\p{N}/]+\s*/u, "").trim();
    let name = strip(base);
    if (!name) {
      const entries: any[] = ctx?.sessionManager?.getEntries?.() ?? [];
      for (let i = entries.length - 1; i >= 0 && !name; i--) {
        if (entries[i]?.type === "session_info" && entries[i].name) name = strip(String(entries[i].name));
      }
    }
    if (!name) {
      const file: string = ctx?.sessionManager?.getSessionFile?.() ?? "";
      name = file.split("/").pop()?.replace(/\.jsonl$/, "").split("_").pop() || "session";
    }
    return name;
  };

  const finish = (rawBase: string, tty: string, ctx: any) => {
    // Jarvis's own rpc child (--mode rpc) has no window and must outlive a spoken /done
    if (isRpcMode(process.argv)) return void ctx.ui.notify("/done: not available in Jarvis's own chat; session stays open", "info");
    const base = cleanBase(rawBase, ctx);
    if (!base.startsWith(PREFIX)) pi.setSessionName(PREFIX + base);
    greyTabOfTty(tty);
    closeWindowOfTty(tty);
    ctx.shutdown();
  };

  pi.on("session_start", async (_e, ctx) => {
    ctx.ui.setWidget("done-tui", (t: any) => { tui = t; return { render: () => [], invalidate() {} }; });
    ctx.ui.onTerminalInput((data: string) => {
      // Typing into the input box while /done waits cancels the close: only a lone /done closes the session.
      if (disarm && (ctx.ui.getEditorText().length > 0 || (data.length > 0 && !data.startsWith("\x1b") && data >= " "))) {
        const cancel = disarm;
        disarm = undefined;
        cancel();
        ctx.ui.notify("/done cancelled: you typed into the input box; session stays open", "info");
        tintTabOfTty(ownTty(), 0.25);
      }
      if (!override) return undefined;
      if (matchesKey(data, "alt+enter") && ctx.ui.getEditorText().trim() === "") {
        const go = override;
        override = undefined;
        go();
        return { consume: true };
      }
      if (ctx.ui.getEditorText().length > 0) override = undefined;
      return undefined;
    });
  });

  pi.registerCommand("done", {
    description: "Run <prompt> to completion, then rename 'done_', exit pi, close window (also: [name] --do <command>)",
    handler: async function handler(args: string, ctx: any): Promise<void> {
      override = undefined;
      const tty = ownTty();
      const m = FLAG.exec(args);
      const text = (m ? args.slice(0, m.index) : args).trim();

      if (m) {
        const command = args.slice(m.index + m[0].length).trim();
        const base = pi.getSessionName() || text;
        if (!base) return void ctx.ui.notify("Session has no name; usage: /done <name> --do <words>", "warning");
        if (!command) return void ctx.ui.notify("--do needs a command: /done [name] --do <words>", "warning");
        if (blocked(ctx.sessionManager.getEntries())) {
          return void warn(ctx, "Open ❗/❕/❓ item in the last reply; command not run, session stays open. /done again (or ⌥⏎ on an empty input) closes anyway", () => void handler(args, ctx));
        }
        ctx.ui.notify(`Running: ${command}`, "info");
        minimizeWindowOfTty(tty);
        const { code, out } = await runShell(command, ctx.cwd);
        if (code !== 0) return void ctx.ui.notify(`Command failed (exit ${code}); session stays open\n${out}`, "error");
        if (ctx.ui.getEditorText().trim() !== "") return void ctx.ui.notify("/done: input box holds text; session stays open", "warning");
        return finish(base, tty, ctx);
      }

      const arm = (base: string, from: number) => {
        armed = true;
        pi.events.emit("done:armed", {});
        minimizeWindowOfTty(tty);
        const off = pi.on("agent_settled", async (ev, sctx) => {
          off();
          armed = false;
          disarm = undefined;
          pi.events.emit("done:disarmed", {});
          if (sctx.ui.getEditorText().trim() !== "") return void sctx.ui.notify("/done: input box holds text; session stays open", "warning");
          const last = lastAssistant(sctx.sessionManager.getEntries().slice(from));
          const reason = ev.aborted || last?.stopReason === "aborted" ? "aborted"
            : !last ? "no reply"
            : last.stopReason === "error" ? `error${last.errorMessage ? `: ${last.errorMessage}` : ""}`
            : hasOpenItem(textOf(last)) ? "open ❗/❕/❓ item in the reply"
            : "";
          if (reason) return void sctx.ui.notify(`/done: not successful (${reason}); session stays open`, "warning");
          finish(base, tty, sctx);
        });
        disarm = () => { off(); armed = false; pi.events.emit("done:disarmed", {}); };
        return off;
      };

      if (!text) {
        if (!ctx.isIdle()) {
          if (armed) return void ctx.ui.notify("/done already waiting for a run to finish", "warning");
          arm(pi.getSessionName() || "session", 0);
          return void ctx.ui.notify("/done: closing once the current run finishes, unless it needs you", "info");
        }
        const base = pi.getSessionName();
        if (!base) return void ctx.ui.notify("Session has no name; usage: /done <prompt>", "warning");
        if (blocked(ctx.sessionManager.getEntries())) {
          return void warn(ctx, "Open ❗/❕/❓ item in the last reply; session stays open. /done again (or ⌥⏎ on an empty input) closes anyway", () => void handler(args, ctx));
        }
        return finish(base, tty, ctx);
      }

      if (armed) return void ctx.ui.notify("/done already waiting for a run to finish", "warning");
      const off = arm(pi.getSessionName() || nameFromPrompt(text), ctx.sessionManager.getEntries().length);
      try {
        await pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "followUp" });   // queue behind a running turn
      } catch (e) {
        off();
        armed = false;
        pi.events.emit("done:disarmed", {});
        ctx.ui.notify(`/done: could not send prompt (${e}); session stays open`, "error");
      }
    },
  });
}
