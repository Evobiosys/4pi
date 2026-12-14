// node --test edit_view_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { ADD_ON, DEL_ON, GREY_ON, diff, editViewClick, parseEditFence, renderEditBlock, renderView } from "./edit_view.ts";

const O = "Here is the report.However the note about the appendix is not important - is possible to ship it without the appendix in this case sooner?";
const E = "here is the report. However the note about the appendix is not important. Is it possible to ship it without the appendix in this case sooner?";
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

test("diff ops reconstruct both texts", () => {
  const ops = diff(O, E);
  assert.equal(ops.filter((o) => o.t !== "ins").map((o) => o.s).join(""), O);
  assert.equal(ops.filter((o) => o.t !== "del").map((o) => o.s).join(""), E);
});

test("char-level: Here→here marks only the letters, added space shows", () => {
  const ops = diff(O, E);
  assert.deepEqual(ops.slice(0, 3), [{ t: "del", s: "H" }, { t: "ins", s: "h" }, { t: "eq", s: "ere is the report." }]);
  assert.ok(ops.some((o) => o.t === "ins" && o.s === " "), "added space is its own green op");
});

test("edited view: text is the edited text, added chars on green bg, nothing red", () => {
  const out = renderView("edited", O, E);
  assert.equal(strip(out), E);
  assert.ok(out.includes(ADD_ON));
  assert.ok(!out.includes("\x1b[41m") && !out.includes("\x1b[9m"));
});

test("diff view: removed red+strike, added green, inline", () => {
  const out = renderView("diff", O, E);
  assert.ok(out.includes(DEL_ON) && out.includes("\x1b[9m") && out.includes("\x1b[42m"));
  assert.equal(strip(out).length, diff(O, E).reduce((n, o) => n + o.s.length, 0));
});

test("original view: grey, plain original text", () => {
  const out = renderView("original", O, E);
  assert.ok(out.startsWith(GREY_ON));
  assert.equal(strip(out), O);
});

const FENCE = "```edit\nlabel: Version A\norig: " + O + "\nedited: " + E + "\n```";

test("fence parses, incl. streaming (no closing fence) and missing fields", () => {
  assert.deepEqual(parseEditFence(FENCE), { orig: O, edited: E, label: "Version A" });
  assert.equal(parseEditFence(FENCE.replace(/\n```$/, ""))?.edited, E);
  assert.equal(parseEditFence("```edit\norig: x\n```"), undefined);
});

test("block copy-safety: no bar/border chars, labels on own line, text on own line", () => {
  const out = renderEditBlock(FENCE, (u, t) => `<${u}|${t}>`)!;
  const plain = renderEditBlock(FENCE, (_u, t) => t)!;
  const lines = strip(plain).split("\n");
  assert.ok(lines.every((l) => !/^[│>|┃▏]/.test(l)), "no leading bar");
  assert.match(lines[0], /^Version A\s+\[edited\] \[diff\] \[original\]$/);
  assert.equal(lines[1], "");
  assert.equal(lines[2].replace(/\\(.)/g, "$1"), E, "text line is exactly the edited text (markdown escapes only)");
  assert.ok(out.includes("pi-focus:edit/") && out.includes("/diff") && out.includes("/original"));
  assert.ok(!out.includes("\x1b]8") || out.includes("<"), "no raw OSC from this module");
});

test("click toggles the view in place, state per block", () => {
  const first = renderEditBlock(FENCE, (u, t) => `<${u}|${t}>`)!;
  const id = /edit\/([0-9a-z]+)\/diff/.exec(first)![1];
  assert.ok(editViewClick(`pi-focus:edit/${id}/diff`));
  assert.ok(renderEditBlock(FENCE)!.includes(DEL_ON));
  assert.ok(editViewClick(`pi-focus:edit/${id}/original`));
  assert.ok(renderEditBlock(FENCE)!.includes(GREY_ON));
  assert.ok(!editViewClick("pi-focus:fold/3"));
  editViewClick(`pi-focus:edit/${id}/edited`);
});

test("markdown punctuation in the text is escaped, not lost", () => {
  const out = renderEditBlock("```edit\norig: a *b* #1\nedited: a *b* #2\n```")!;
  assert.ok(out.includes("\\*b\\*"));
});
