// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /sub [instructions] — spawn a child session UNDER this live session (graph edge, report-up protocol, own window).
 *
 * Dialog: instructions field (prefilled with the text after /sub) · [ ] include open roadmap items + context from top sessions ·
 * Advanced: [ ] also archived rows · [x] share last handover (fresh/stale shown; on by default only when fresh). Without the context
 * box the child is EMPTY: it gets only the instructions + the report-up protocol. The work is done by ~/.pi/scripts/subsession.py spawn.
 * System-prompt cost: zero (registerCommand + ui.custom only; nothing reaches the model).
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { hitRow, move, newForm, parseHandoverLine, render, spawnArgs, toggle, type Form } from "./subsession_dialog.ts";

const SCRIPT = join(homedir(), ".pi", "scripts", "subsession.py");
const run = (args: string[]): Promise<{ ok: boolean; out: string }> =>
  new Promise((res) => execFile("python3", ["-I", SCRIPT, ...args], { encoding: "utf8", timeout: 120_000 }, (err, stdout, stderr) =>
    res({ ok: !err, out: (String(stdout ?? "") + String(stderr ?? "")).trim() })));

class SubDialog implements Component {
  constructor(private tui: TUI, private theme: any, private form: Form, private done: (f: Form | undefined) => void) {}
  invalidate(): void {}
  render(width: number): string[] {
    const fg = (c: string, t: string) => (this.theme?.fg ? this.theme.fg(c, t) : t);
    return render(this.form).map((l, i) => truncateToWidth(i === 0 ? fg("accent", l) : l, Math.max(10, width)));
  }
  handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined {
    const row = e.type === "click" ? hitRow(e.y) : undefined;
    if (!row) return undefined;
    if (row === "spawn") this.finish();
    else { this.form = { ...toggle(this.form, row), focus: row }; this.tui.requestRender(); }
    return { handled: true };
  }
  private finish(): void {
    if (this.form.text.trim()) this.done(this.form);
  }
  handleInput(data: string): void {
    if (data.startsWith("\x1b[<") || data.startsWith("\x1b[M")) return;   // raw mouse reports: not ours
    const f = this.form;
    if (matchesKey(data, "escape")) { this.done(undefined); return; }
    if (matchesKey(data, "enter")) { this.finish(); return; }
    if (matchesKey(data, "tab") || matchesKey(data, "down")) this.form = move(f, 1);
    else if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) this.form = move(f, -1);
    else if (f.focus === "text") {
      if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") this.form = { ...f, text: f.text.slice(0, -1) };
      else if (data.length && !data.startsWith("\x1b") && data >= " ") this.form = { ...f, text: f.text + data.replace(/[\r\n]+/g, " ") };
    } else if (data === " ") this.form = toggle(f, f.focus);
    this.tui.requestRender();
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("sub", {
    description: "Spawn a child session under this one (instructions + optional roadmap context) | /sub [instructions]",
    handler: async (args, ctx) => {
      const parent = ctx.sessionManager.getSessionId?.() ?? "";
      if (!parent) { ctx.ui.notify("/sub: no session id yet", "error"); return; }
      const h = await run(["handover", "--parent", parent]);
      const form = await ctx.ui.custom<Form | undefined>(
        (tui, theme, _kb, done) => new SubDialog(tui, theme, newForm(args.trim(), parseHandoverLine(h.out.split("\n")[0] ?? "")), done),
        { overlay: true, overlayOptions: { anchor: "bottom-center", width: "90%", margin: { bottom: 3 } } },
      );
      if (!form) return;
      ctx.ui.notify("spawning the sub-session ...", "info");
      const r = await run(spawnArgs(parent, form));
      ctx.ui.notify(r.ok ? r.out.split("\n").slice(-1)[0] : `/sub failed: ${r.out.slice(-300)}`, r.ok ? "info" : "error");
    },
  });
}
