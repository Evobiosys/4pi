// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test session_close_check_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOP_DIV, ROAD_DIV, STASH_DIV, BOT_DIV } from "./roadmap_blocks.ts";
import { parseVerdict, attemptOrder, checkItem, gatherEvidence, isMerged, runCheck, showPopup, withPopupLock, whyText, withTokenWait, resetDelay, viaBacklog, BACKLOG_POLL_MS, LOG_DIR, otherSessionsDone, localIdleFrom, writeStatus, type Deps } from "./session_close_check.ts";
import type { OpenItem } from "./session_close_rows.ts";

const item = (o: Partial<OpenItem> = {}): OpenItem => ({ section: "roadmap", mark: " ", line: "- [ ] write the thing", text: "write the thing", notes: [], handoverIntended: false, ...o });

function deps(o: Partial<Deps> & { localReply?: string; haikuReply?: string; sonnetReply?: string } = {}) {
  const calls: string[] = [], popups: { title: string; body: string; companion: string; details?: string }[] = [], logs: string[] = [];
  const d: Deps = {
    localUp: async () => true,
    local: async () => { calls.push("local"); return o.localReply ?? '{"verdict":"open","why":"nothing yet"}'; },
    claude: async (model) => { calls.push(model); return (model.includes("haiku") ? o.haikuReply : o.sonnetReply) ?? '{"verdict":"open","why":"x"}'; },
    popup: async (title, body, companion, details) => { popups.push({ title, body, companion, details }); },
    log: (l) => logs.push(l),
    ...o,
  };
  return { d, calls, popups, logs };
}

test("parseVerdict: a 'done' whose own reason denies the work is downgraded to unsure (live test 2026-11-02)", () => {
  const live = '{"verdict":"done","why":"Session log shows the assistant only replied \'ok\' to a test prompt; no bicycle purchase or office-related work appears."}';
  assert.equal(parseVerdict(live).verdict, "unsure");
  assert.equal(parseVerdict('{"why":"nothing in the log mentions it","verdict":"done"}').verdict, "unsure");
  assert.equal(parseVerdict('{"why":"File exists at the named path with content hello","verdict":"done"}').verdict, "done");
  assert.equal(parseVerdict('{"why":"no sign of it","verdict":"open"}').verdict, "open");
});

test("parseVerdict: JSON anywhere in the reply, bare word fallback, else unsure", () => {
  assert.deepEqual(parseVerdict('Sure.\n{"verdict":"done","why":"commit abc"}\n'), { verdict: "done", why: "commit abc" });
  assert.equal(parseVerdict('verdict: OPEN, nothing found').verdict, "open");
  assert.equal(parseVerdict("no idea").verdict, "unsure");
  assert.equal(parseVerdict('{"verdict":"finished"}').verdict, "unsure");
  assert.equal(parseVerdict("").verdict, "unsure");
});

test("attemptOrder: default local → haiku → sonnet; #check:haiku skips local; #check:sonnet sonnet only", () => {
  assert.deepEqual(attemptOrder(item(), true), ["local", "haiku", "sonnet"]);
  assert.deepEqual(attemptOrder(item(), false), ["haiku", "sonnet"]);
  assert.deepEqual(attemptOrder(item({ checker: "local" }), true), ["local", "haiku", "sonnet"]);
  assert.deepEqual(attemptOrder(item({ checker: "haiku" }), true), ["haiku", "sonnet"]);
  assert.deepEqual(attemptOrder(item({ checker: "sonnet" }), true), ["sonnet"]);
});

test("local-llm down → Haiku is called, local never", async () => {
  const { d, calls } = deps({ localUp: async () => false, haikuReply: '{"verdict":"done","why":"merged"}' });
  const r = await checkItem(item(), "evidence", d, false);
  assert.deepEqual(calls, ["claude-haiku-5-5"]);
  assert.deepEqual([r.verdict, r.by], ["done", "haiku"]);
});

test("local host up and sure → only local; local throws → Haiku; local unsure → Haiku; Haiku unsure → Sonnet", async () => {
  let x = deps({ localReply: '{"verdict":"done","why":"ok"}' });
  assert.equal((await checkItem(item(), "e", x.d, true)).by, "local");
  assert.deepEqual(x.calls, ["local"]);
  x = deps({ local: async () => { throw new Error("tunnel"); }, haikuReply: '{"verdict":"open","why":"no"}' });
  assert.deepEqual([(await checkItem(item(), "e", x.d, true)).by, x.calls], ["haiku", ["claude-haiku-5-5"]]);
  // unsure climbs one rung at a time (local → Haiku → Sonnet); Haiku settles what it can
  x = deps({ localReply: '{"verdict":"unsure","why":"?"}', haikuReply: '{"verdict":"done","why":"ok"}', sonnetReply: '{"verdict":"open","why":"never asked"}' });
  const r = await checkItem(item(), "e", x.d, true);
  assert.deepEqual(x.calls, ["local", "claude-haiku-5-5"]);
  assert.deepEqual([r.verdict, r.by], ["done", "haiku"]);
  x = deps({ localReply: '{"verdict":"unsure","why":"?"}', haikuReply: '{"verdict":"unsure","why":"?"}', sonnetReply: '{"verdict":"done","why":"yes"}' });
  assert.deepEqual([(await checkItem(item(), "e", x.d, true)).by, x.calls], ["sonnet", ["local", "claude-haiku-5-5", "claude-sonnet-5-5"]]);
  x = deps({ haikuReply: '{"verdict":"unsure","why":"?"}', sonnetReply: '{"verdict":"open","why":"no"}' });
  assert.deepEqual([(await checkItem(item(), "e", x.d, false)).by, x.calls], ["sonnet", ["claude-haiku-5-5", "claude-sonnet-5-5"]]);
});

test("every checker failing → unsure, never throws", async () => {
  const boom = async () => { throw new Error("down"); };
  const { d } = deps({ local: boom, claude: boom });
  const r = await checkItem(item(), "e", d, true);
  assert.equal(r.verdict, "unsure");
  assert.match(r.why, /down/);
});

test("the prompt carries the row text, notes, section and evidence", async () => {
  let seen = "";
  const { d } = deps({ localUp: async () => false, claude: async (_m, p) => { seen = p; return '{"verdict":"open","why":""}'; } });
  await checkItem(item({ notes: ["  Notes: see /tmp/a.txt"] }), "EVIDENCE-BLOCK", d, false);
  for (const s of ["write the thing", "see /tmp/a.txt", "roadmap", "EVIDENCE-BLOCK", "verdict"]) assert.ok(seen.includes(s), s);
});

test("gatherEvidence: named files exist/missing, git log of the cwd, session log tail", () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-ev-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "f.txt"), "x");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first commit"], { cwd: dir });
  const present = join(dir, "f.txt"), absent = join(dir, "nope.txt");
  const sess = join(dir, "s.jsonl");
  writeFileSync(sess, Array.from({ length: 100 }, (_, i) => JSON.stringify({ n: i })).join("\n"));
  const ev = gatherEvidence(item({ text: `build ${present} and ${absent}` }), { cwd: dir, sessionFile: sess });
  assert.match(ev, new RegExp(`${present.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: exists`));
  assert.match(ev, /nope\.txt: MISSING/);
  assert.match(ev, /f\.txt: exists, modified \S+, 1 bytes$/m);   // exists + mtime + size only, never content
  assert.doesNotMatch(ev, /starts:/);
  assert.match(ev, /first commit/);
  assert.match(ev, /"n":99/);
  assert.doesNotMatch(ev, /"n":3\}/);   // only the tail
});

test("gatherEvidence: only paths inside the cwd; dot segments and outside paths are neither stat'd nor read", () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-ev2-"));
  mkdirSync(join(dir, ".secret"));
  writeFileSync(join(dir, ".secret", "key"), "TOPSECRET");
  writeFileSync(join(dir, "ok.txt"), "TOPSECRET");
  const outside = mkdtempSync(join(tmpdir(), "scc-out-"));
  writeFileSync(join(outside, "o.txt"), "TOPSECRET");
  const text = `see ${join(dir, "ok.txt")} ${join(dir, ".secret", "key")} ${outside}/o.txt ~/.ssh/id_ed25519 ${dir}/../x.txt ${dir}-sibling/y.txt`;
  const ev = gatherEvidence(item({ text }), { cwd: dir });
  assert.match(ev, /ok\.txt: exists/);
  assert.doesNotMatch(ev, /TOPSECRET|\.secret|o\.txt|id_ed25519|x\.txt|sibling/);
});

function companionFile(dir: string, rows: string[]) {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "companion_pi001102_1200.md");
  writeFileSync(f, ["", TOP_DIV, "- [ ] plus a", ROAD_DIV, "", ...rows, BOT_DIV, ""].join("\n"));
  return f;
}

test("runCheck: done → row rewritten to [k]; open/unsure → ONE popup listing them; handover-intended never checked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-run-"));
  const f = companionFile(join(dir, "roadmaps"), ["- [ ] road done one", "- [ ] road open two", "- [ ] road unsure three", "- [ ] road later #handover-intended"]);
  const replies = new Map([["road done one", '{"verdict":"done","why":"w"}'], ["road open two", '{"verdict":"open","why":"w"}']]);
  let prompts: string[] = [];
  const { d, popups } = deps({ localUp: async () => false, claude: async (_m, p) => { prompts.push(p); const k = [...replies.keys()].find(k => p.includes(`ROW: ${k}`)); return k ? replies.get(k)! : "garbled"; } });
  const out = await runCheck({ companion: f, id: "pi001102_1200", cwd: dir }, d);
  const text = readFileSync(f, "utf8");
  assert.match(text, /^- \[k\] road done one$/m);
  assert.match(text, /^- \[ \] road open two$/m);
  assert.match(text, /^- \[ \] road later #handover-intended$/m);
  assert.equal(popups.length, 1);
  assert.equal(popups[0].title, "Session pi001102_1200 closed with open items");
  assert.equal(popups[0].body, "• plus a\n• road open two\n• road unsure three");
  assert.match(popups[0].details!, /road open two\n {4}roadmap · open/);
  assert.match(popups[0].details!, /road unsure three\n {4}roadmap · unsure/);
  assert.match(popups[0].details!, /plus a\n {4}SesPrio\+/);
  assert.doesNotMatch(popups[0].body, /road done one|road later/);
  assert.equal(popups[0].companion, f);
  assert.equal(prompts.some(p => p.includes("road later")), false);
  assert.deepEqual(out.marked, 1);
});

test("runCheck: everything done → no popup; nothing open → no model call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-run2-"));
  const f = companionFile(join(dir, "roadmaps"), ["- [ ] only"]);
  writeFileSync(f, readFileSync(f, "utf8").replace("- [ ] plus a\n", ""));
  const a = deps({ localUp: async () => false, haikuReply: '{"verdict":"done","why":"w"}' });
  await runCheck({ companion: f, id: "pi001102_1200", cwd: dir }, a.d);
  assert.equal(a.popups.length, 0);
  assert.match(readFileSync(f, "utf8"), /^- \[k\] only$/m);
  const b = deps();
  await runCheck({ companion: f, id: "pi001102_1200", cwd: dir }, b.d);
  assert.deepEqual(b.calls, []);
  assert.equal(b.popups.length, 0);
});

/** Stub bin dir: osascript answers by script kind (dialog / list / Terminal launch), every call is logged; `open` logs its args. */
function stubBin(dialog: string[], list: string[], checks: string[] = []) {
  const bin = mkdtempSync(join(tmpdir(), "scc-bin-")), out = join(bin, "out");
  mkdirSync(out);
  const q = (a: string[]) => a.map(x => `'${x}'`).join(" ");
  writeFileSync(join(bin, "osascript"), `#!/bin/sh
case "$2" in
  *'NSAlert'*) printf '%s\\n' "$@" >> ${out}/checks; n=$(wc -l < ${out}/checks-n 2>/dev/null || echo 0); echo x >> ${out}/checks-n; set -- ${q(checks)}; shift $n 2>/dev/null; echo "$1";;
  *'choose from list'*) printf '%s\\n' "$@" >> ${out}/list; n=$(wc -l < ${out}/list-n 2>/dev/null || echo 0); echo x >> ${out}/list-n; set -- ${q(list)}; shift $n 2>/dev/null; echo "$1";;
  *) printf '%s\\n' "$@" >> ${out}/dialog; n=$(wc -l < ${out}/dialog-n 2>/dev/null || echo 0); echo x >> ${out}/dialog-n; set -- ${q(dialog)}; shift $n 2>/dev/null; echo "$1";;
esac
`); chmodSync(join(bin, "osascript"), 0o755);
  writeFileSync(join(bin, "python3"), `#!/bin/sh\ncat "$3" >> ${out}/terminal; echo "LAUNCHED window 1"\n`); chmodSync(join(bin, "python3"), 0o755);
  writeFileSync(join(bin, "open"), `#!/bin/sh\nprintf '%s\\n' "$@" >> ${out}/open\n`); chmodSync(join(bin, "open"), 0o755);
  return { env: { PATH: `${bin}:${process.env.PATH}` }, out };
}
const ctx = { id: "pi001103_1", cwd: "/work/proj", sessionFile: "/s/pi001103_1.jsonl", why: "- row\n    reason: no commit" };

test("showPopup: dialog carries title, items, Restore session and More…", async () => {
  const { env, out } = stubBin(["OK"], []);
  await showPopup("Session s closed with open items", "[roadmap] row (open)", "/x/companion_s.md", env, undefined, ctx);
  const args = readFileSync(join(out, "dialog"), "utf8");
  assert.match(args, /Session s closed with open items/);
  assert.match(args, /\[roadmap\] row \(open\)/);
  assert.match(args, /Restore session/);
  assert.match(args, /giving up after 600/);
  assert.equal(existsSync(join(out, "terminal")), false);
});

test("showPopup: 'Restore session' opens a Terminal window running pi --session <file> in the cwd (no model prompt)", async () => {
  const { env, out } = stubBin(["Restore session"], []);
  await showPopup("t", "b", "/x/c.md", env, undefined, ctx);
  const t = readFileSync(join(out, "terminal"), "utf8");
  assert.match(t, /cd '\/work\/proj' \|\| exit 1\nexec pi --session '\/s\/pi001103_1\.jsonl'/);
  assert.doesNotMatch(t, /Read /);
});

test("showPopup: More… → 'Open companion' opens the file with `open -t`, then the dialog returns", async () => {
  const { env, out } = stubBin(["More…", "OK"], ["Open companion"]);
  await showPopup("t", "b", "/x/c.md", env, undefined, ctx);
  assert.equal(readFileSync(join(out, "open"), "utf8"), "-t\n/x/c.md\n");
  assert.equal(readFileSync(join(out, "dialog-n"), "utf8").trim().split("\n").length, 2);
});

test("showPopup: More… → 'Why still open?' writes the reasoning file and starts a pi session with a prompt that reads it", async () => {
  const { env, out } = stubBin(["More…", "OK"], ["Why still open? (new pi session)"]);
  await showPopup("t", "b", "/x/c.md", env, undefined, { ...ctx, id: "pi001103_why" });
  const t = readFileSync(join(out, "terminal"), "utf8");
  assert.match(t, /cd '\/work\/proj' \|\| exit 1\nexec pi 'Read .*pi001103_why-why\.txt/);
  const f = join(LOG_DIR(), "pi001103_why-why.txt");
  assert.equal(readFileSync(f, "utf8"), ctx.why);
  execFileSync("trash", [f]);
});

test("showPopup: More… → '▸ Details' reopens with the details body and a '▾ Hide details' entry; OK then ends", async () => {
  const { env, out } = stubBin(["More…", "More…", "OK"], ["▸ Details", "▾ Hide details"]);
  await showPopup("t", "• buy a red bicycle", "/x/c.md", env, "▾ buy a red bicycle\n    roadmap · open · #aigen", ctx);
  const dialog = readFileSync(join(out, "dialog"), "utf8"), list = readFileSync(join(out, "list"), "utf8");
  assert.doesNotMatch(dialog.split("\n").slice(0, 8).join("\n"), /#aigen/);
  assert.match(dialog, /#aigen/);
  assert.match(list, /▸ Details/); assert.match(list, /▾ Hide details/);
});

test("showPopup: More… → 'Show all N rows' reopens the dialog with every row and the list then offers 'Show fewer'", async () => {
  const { env, out } = stubBin(["More…", "More…", "OK"], ["… and 2 more (show all)", "Show fewer"]);
  await showPopup("t", "• a\n… and 2 more", "/x/c.md", env, undefined, { ...ctx, all: { body: "• a\n• b\n• c", details: "▾ a", hidden: 2 } });
  const dialog = readFileSync(join(out, "dialog"), "utf8"), list = readFileSync(join(out, "list"), "utf8");
  assert.match(dialog, /• c/);
  assert.match(list, /… and 2 more \(show all\)/); assert.match(list, /Show fewer/);
});

test("showPopup: checkbox dialog — ticked rows go to tick() by original index, leave the list, and the next round lists only the rest", async () => {
  const { env, out } = stubBin([], [], ['{"button":"More…","checked":[1]}', '{"button":"OK","checked":[1]}']);
  const ticked: number[][] = [];
  await showPopup("t", "b", "/x/c.md", env, undefined, { ...ctx, rows: [{ title: "a", detail: "da" }, { title: "b", detail: "db" }, { title: "c", detail: "dc" }], tick: (i) => ticked.push(i) });
  assert.deepEqual(ticked, [[1], [2]]);
  const calls = readFileSync(join(out, "checks"), "utf8");
  assert.match(calls, /"title":"b"/);
  assert.equal((calls.match(/"title":"b"/g) ?? []).length, 1);   // second round no longer lists b
});

test("whyText: lists only rows still open/unsure with verdict, checker and reason", () => {
  const mk = (text: string, verdict: any, why: string) => ({ item: { text, section: "SesPrio+", notes: [] } as any, verdict, why, by: "haiku" as const });
  const t = whyText("sid", [mk("done row", "done", "ok"), mk("open row", "open", "no commit found")]);
  assert.match(t, /open row/); assert.match(t, /no commit found/); assert.doesNotMatch(t, /done row/);
});

test("isMerged: only a compaction entry carrying details.mergedAt counts (log text that merely mentions it does not)", () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-merged-"));
  const plain = join(dir, "a.jsonl"), merged = join(dir, "b.jsonl");
  const talk = JSON.stringify({ type: "message", message: { role: "assistant", content: 'sm.appendCompaction(summary, null, 1, { "mergedAt": "x" })' } });
  writeFileSync(plain, [JSON.stringify({ type: "session" }), talk].join("\n"));
  writeFileSync(merged, [JSON.stringify({ type: "session" }), talk, JSON.stringify({ type: "compaction", summary: "s", details: { mergedAt: "2026-11-02T10:00:00Z" } }), ""].join("\n"));
  assert.equal(isMerged(plain), false);
  assert.equal(isMerged(merged), true);
  assert.equal(isMerged(join(dir, "missing.jsonl")), false);
  assert.equal(isMerged(undefined), false);
});

test("runCheck: a merged session is skipped (no model call, no popup, rows untouched)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-run3-"));
  const f = companionFile(join(dir, "roadmaps"), ["- [ ] row"]);
  const sess = join(dir, "s.jsonl");
  writeFileSync(sess, JSON.stringify({ type: "compaction", details: { mergedAt: "t" } }) + "\n");
  const before = readFileSync(f, "utf8");
  const x = deps();
  const out = await runCheck({ companion: f, id: "pi001102_1200", cwd: dir, sessionFile: sess }, x.d);
  assert.deepEqual([x.calls, x.popups.length, out.results.length, readFileSync(f, "utf8") === before], [[], 0, 0, true]);
  assert.ok(x.logs.some(l => /merged/.test(l)));
});

test("runCheck: the companion path handed over wins over the id (legacy UUID sessions: id != file key)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-run4-"));
  const f = companionFile(join(dir, "roadmaps"), ["- [ ] row"]);
  const x = deps({ localUp: async () => false, haikuReply: '{"verdict":"done","why":"w"}' });
  const out = await runCheck({ companion: f, id: "01a1aaaa-0000-7000-8000-000000000000", cwd: dir }, x.d);
  assert.equal(out.results.length, 2);   // "plus a" + "row"
  assert.match(readFileSync(f, "utf8"), /^- \[k\] row$/m);
});

test("runCheck: a connected fork checks its OWN SesPrio+ section plus the shared roadmap rows, and marks inside that section", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-run5-"));
  mkdirSync(join(dir, "roadmaps"));
  const f = join(dir, "roadmaps", "companion_pi001102_1200.md");
  writeFileSync(f, ["", TOP_DIV, "- [ ] main plus", ROAD_DIV, "", "- [ ] shared road", "# fork pi001102_1200~f1 from pi001102_1200 2026-11-02 12:00 (connected)", "- [ ] fork plus", BOT_DIV, ""].join("\n"));
  const seen: string[] = [];
  const x = deps({ localUp: async () => false, claude: async (_m, p) => { seen.push(p.match(/^ROW: (.*)$/m)![1]); return '{"verdict":"done","why":"w"}'; } });
  await runCheck({ companion: f, id: "pi001102_1200~f1", cwd: dir }, x.d);
  assert.deepEqual(seen.sort(), ["fork plus", "shared road"]);
  const text = readFileSync(f, "utf8");
  assert.match(text, /^- \[ \] main plus$/m);
  assert.match(text, /^- \[k\] fork plus$/m);
  assert.match(text, /^- \[k\] shared road$/m);
});

test("runCheck: pinned prompts are listed in the popup, never sent to a checker, never marked [k]; pins-only session still pops up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-pin-"));
  mkdirSync(join(dir, "roadmaps"));
  const comp = join(dir, "roadmaps", "companion_pi001102_1300.md");
  writeFileSync(comp, ["", TOP_DIV, ROAD_DIV, "", "- [x] done", BOT_DIV, ""].join("\n"));
  const sf = join(dir, "s.jsonl");
  writeFileSync(sf, JSON.stringify({ type: "custom", customType: "prompt-sidebar-pins", data: [{ id: "a", text: "is the guard live?", fullTime: "t" }] }) + "\n");
  const { d, calls, popups } = deps();
  const r = await runCheck({ companion: comp, id: "pi001102_1300", cwd: dir, sessionFile: sf }, d);
  assert.deepEqual(calls, []);
  assert.equal(r.marked, 0);
  assert.equal(popups.length, 1);
  assert.ok(popups[0].body.includes("• is the guard live?"));
  assert.ok(popups[0].details!.includes("pinned prompt · open"));
});

test("runCheck: pinned prompt next to a done row → row marked [k], pin stays in the popup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-pin-"));
  mkdirSync(join(dir, "roadmaps"));
  const comp = join(dir, "roadmaps", "companion_pi001102_1301.md");
  writeFileSync(comp, ["", TOP_DIV, ROAD_DIV, "", "- [ ] row one", BOT_DIV, ""].join("\n"));
  const sf = join(dir, "s.jsonl");
  writeFileSync(sf, JSON.stringify({ type: "custom", customType: "prompt-sidebar-pins", data: [{ id: "a", text: "unread", fullTime: "t" }] }) + "\n");
  const { d, popups } = deps({ localUp: async () => false, haikuReply: '{"verdict":"done","why":"ok"}' });
  await runCheck({ companion: comp, id: "pi001102_1301", cwd: dir, sessionFile: sf }, d);
  assert.ok(readFileSync(comp, "utf8").includes("- [k] row one"));
  assert.equal(popups[0].body, "• unread");
});

test("localIdleFrom: up and load under 1.5 = idle; busy (backlog) or down = not idle → Haiku", () => {
  assert.equal(localIdleFrom("local-llm up, load ok", "0.40 0.30 0.20"), true);
  assert.equal(localIdleFrom("local-llm up, load high", "3.10 2.00 1.00"), false);
  assert.equal(localIdleFrom("local-llm down, load none", "0.1"), false);
  assert.equal(localIdleFrom("local-llm up, load ok (away: VPN)", "0.2"), true);
  assert.equal(localIdleFrom("local-llm up, load ok", ""), false);
});

test("otherSessionsDone: a row with the same clean title marked [x]/[k] in another companion file is evidence ('another session did it')", () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-other-"));
  writeFileSync(join(dir, "companion_a.md"), "- [x] #aigen auto: buy a red bicycle for the office @2026-11-01 10:00\n- [ ] something else\n");
  writeFileSync(join(dir, "companion_b.md"), "- [k] write the report\n");
  writeFileSync(join(dir, "companion_self.md"), "- [x] buy a red bicycle for the office\n");
  const hits = otherSessionsDone("#loose auto: buy a red bicycle for the office #check:haiku @2026-11-02 12:57:58", dir, join(dir, "companion_self.md"));
  assert.equal(hits.length, 1);
  assert.match(hits[0], /companion_a\.md: \[x\]/);
  assert.deepEqual(otherSessionsDone("nothing like it", dir, join(dir, "companion_self.md")), []);
});

test("writeStatus: one JSON line per session in status.json; finished entries keep their summary (menu line source)", () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-status-"));
  writeStatus(dir, "s1", { state: "checking", open: 3, by: "haiku" });
  writeStatus(dir, "s2", { state: "done", open: 1, marked: 2 });
  writeStatus(dir, "s1", { state: "done", open: 0, marked: 3 });
  const j = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
  assert.equal(j.s1.state, "done"); assert.equal(j.s1.marked, 3); assert.equal(j.s2.open, 1);
  assert.ok(typeof j.s1.at === "number");
});

test("withTokenWait: a limit failure waits until the named reset and retries; other errors throw at once", async () => {
  const waits: number[] = [];
  let n = 0;
  const r = await withTokenWait(async () => { if (n++ < 2) throw new Error("claude exit 1: 5-hour limit reached ∙ resets 3pm"); return "ok"; }, { sleep: async ms => { waits.push(ms); }, now: () => new Date(2026, 10, 4, 14, 0).getTime() });
  assert.equal(r, "ok");
  assert.equal(waits.length, 2);
  assert.equal(waits[0], 61 * 60_000);
  await assert.rejects(withTokenWait(async () => { throw new Error("bad flag"); }, { sleep: async () => {} }), /bad flag/);
});

test("withTokenWait: gives up after 12 h; resetDelay reads epoch and am/pm forms", async () => {
  let t = 0;
  await assert.rejects(withTokenWait(async () => { throw new Error("usage limit"); }, { sleep: async ms => { t += ms; }, now: () => t }), /usage limit/);
  assert.ok(t >= 12 * 3_600_000);
  assert.equal(resetDelay("limit|1800000600", 1_800_000_000_000), 600_000 + 60_000);
  assert.equal(resetDelay("no time here", 0), undefined);
});

test("viaBacklog: retries submit while the local host is off, starts the runner, polls until every answer is back", async () => {
  const calls: string[] = [];
  let submits = 0, fetches = 0;
  let got: Record<string, string> | undefined;
  const b = {
    submit: async (_id: string, jobs: Record<string, string>) => { calls.push("submit"); if (++submits < 3) return false; got = Object.fromEntries(Object.keys(jobs).map(k => [k, "{}"])); return true; },
    run: async () => { calls.push("run"); },
    fetch: async () => { calls.push("fetch"); return ++fetches < 2 ? undefined : got; },
  };
  const slept: number[] = [];
  const out = await viaBacklog("j", ["p1", "p2"], { backlog: b, log: () => {}, sleep: async ms => { slept.push(ms); } } as any);
  assert.equal(Object.keys(out).length, 2);
  assert.deepEqual(calls.slice(0, 3), ["submit", "submit", "submit"]);
  assert.ok(calls.includes("run") && calls.includes("fetch"));
  assert.ok(slept.every(ms => ms === BACKLOG_POLL_MS));
});

test("viaBacklog: gives up after maxMs and returns what exists", async () => {
  let t = 0;
  const out = await viaBacklog("j", ["p"], { backlog: { submit: async () => false, run: async () => {}, fetch: async () => undefined }, log: () => {}, sleep: async ms => { t += ms; } } as any, { maxMs: 5 * 60_000, now: () => t });
  assert.deepEqual(out, {});
});

test("runCheck with a backlog: the local host's queued answers decide, an unsure one climbs to Haiku, then Sonnet; popup waits for idle, no direct local call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scc-bl-"));
  const f = join(dir, "companion_pi001105_1.md");
  writeFileSync(f, `${TOP_DIV}\n## SesPrio+\n- [ ] alpha row\n- [ ] beta row\n${ROAD_DIV}\n${STASH_DIV}\n${BOT_DIV}\n`);
  const order: string[] = [];
  const x = deps({ localUp: async () => { throw new Error("localUp must not be called"); }, local: async () => { throw new Error("direct local must not be called"); }, haikuReply: '{"verdict":"unsure","why":"?"}', sonnetReply: '{"verdict":"open","why":"escalated"}' });
  let sent: Record<string, string> = {};
  (x.d as any).backlog = {
    submit: async (_id: string, jobs: Record<string, string>) => { sent = jobs; order.push("submit"); return true; },
    run: async () => {},
    fetch: async () => Object.fromEntries(Object.entries(sent).map(([k, p]) => [k, p.includes("ROW: beta") ? '{"verdict":"unsure","why":"?"}' : '{"verdict":"done","why":"commit abc shows it"}'])),
  };
  x.d.sleep = async () => {}; x.d.waitIdle = async () => { order.push("idle"); };
  const origPopup = x.d.popup; x.d.popup = async (...a) => { order.push("popup"); return origPopup(...a); };
  await runCheck({ companion: f, id: "pi001105_1", cwd: dir }, x.d);
  assert.equal(Object.keys(sent).length, 2);
  assert.match(readFileSync(f, "utf8"), /^- \[k\] alpha row$/m);
  assert.deepEqual(x.calls, ["claude-haiku-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(order, ["submit", "idle", "popup"]);
  assert.equal(x.popups.length, 1);
});

test("localLlmDisabled follows the off-flag file (default ~/.pi/local-llm-off, env PI_LOCAL_LLM_OFF_FLAG)", async () => {
  const { localLlmDisabled } = await import("./session_close_check.ts");
  const flag = join(mkdtempSync(join(tmpdir(), "llmflag-")), "off");
  assert.equal(localLlmDisabled(flag), false);
  writeFileSync(flag, "");
  assert.equal(localLlmDisabled(flag), true);
});

test("withPopupLock: one dialog at a time; a second session waits, the same session never stacks, a dead holder is taken over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "popup-lock-"));
  const order: string[] = [];
  const slow = withPopupLock("a", dir, async () => { order.push("a-start"); await new Promise(r => setTimeout(r, 120)); order.push("a-end"); }, { pollMs: 10 });
  await new Promise(r => setTimeout(r, 30));
  const other = withPopupLock("b", dir, async () => { order.push("b"); }, { pollMs: 10 });
  const same = await withPopupLock("a", dir, async () => { order.push("a-dup"); }, { pollMs: 10 });
  await Promise.all([slow, other]);
  assert.deepEqual(order, ["a-start", "a-end", "b"]);
  assert.equal(same, false);
  writeFileSync(join(dir, "popup.lock"), "999999 ghost");   // holder pid long dead
  assert.equal(await withPopupLock("c", dir, async () => { order.push("c"); }, { pollMs: 10, alive: () => false }), true);
  assert.equal(order.at(-1), "c");
  assert.equal(existsSync(join(dir, "popup.lock")), false);   // released
});

test("local rung is skipped cleanly when unconfigured: no hosts → not idle; no busy probe → never busy", async () => {
  const { localIdle, focusWindowOpen } = await import("./session_close_check.ts");
  const keep = { h: process.env.PI_LOCAL_LLM_HOSTS, b: process.env.PI_BUSY_PROBE_CMD };
  delete process.env.PI_LOCAL_LLM_HOSTS; delete process.env.PI_BUSY_PROBE_CMD;
  try {
    assert.equal(await localIdle(), false);
    assert.equal(await focusWindowOpen(), false);
    process.env.PI_BUSY_PROBE_CMD = "echo true";
    assert.equal(await focusWindowOpen(), true);
  } finally {
    if (keep.h !== undefined) process.env.PI_LOCAL_LLM_HOSTS = keep.h;
    if (keep.b !== undefined) process.env.PI_BUSY_PROBE_CMD = keep.b; else delete process.env.PI_BUSY_PROBE_CMD;
  }
});
