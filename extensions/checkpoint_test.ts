import { test } from "node:test"; import assert from "node:assert";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import ext from "./checkpoint-extension.ts";
import { snapshot, list, restore, repoFor, skipped } from "./checkpoint.ts";
const setup = () => { const d = mkdtempSync(join(tmpdir(), "cp-")); return { d, repo: join(d, "repo"), f: join(d, "a.txt"), g: join(d, "b.txt") }; };
test("snapshot, list oldest-first, restore files only", async () => {
  const { repo, f, g } = setup();
  writeFileSync(f, "one"); await snapshot(repo, f, "s1", "t1");
  writeFileSync(f, "two"); writeFileSync(g, "bee"); await snapshot(repo, f, "s1", "t2"); await snapshot(repo, g, "s1", "t3");
  const l = await list(repo); assert.equal(l.length, 3); assert.deepEqual(l.map((x) => x.n), [1, 2, 3]); assert.match(l[1].label, /s1 t2 .*a\.txt/);
  writeFileSync(f, "three");
  const r = await restore(repo, 1); assert.equal(readFileSync(f, "utf8"), "one"); assert.equal(readFileSync(g, "utf8"), "bee"); assert.ok(r.files >= 1);
  assert.equal((await list(repo)).length, 5); // backup + restore note are undo-safe commits
  const back = (await list(repo)).find((x) => /pre-restore/.test(x.label))!; await restore(repo, back.n); assert.equal(readFileSync(f, "utf8"), "three");
});
test("unchanged file still gets a checkpoint per call", async () => {
  const { repo, f } = setup(); writeFileSync(f, "x"); await snapshot(repo, f, "s", "a"); await snapshot(repo, f, "s", "b"); assert.equal((await list(repo)).length, 2);
});
test("missing file and unknown n fail soft", async () => {
  const { repo, f } = setup(); await snapshot(repo, f + ".nope", "s", "a"); assert.deepEqual(await list(repo), []);
  await assert.rejects(restore(repo, 9));
});
test("skip regenerable and own repo; repoFor stable per cwd", () => {
  assert.ok(skipped("/p/node_modules/x/a.js")); assert.ok(skipped("/p/.rollback-repo/a")); assert.ok(!skipped("/p/src/a.ts"));
  assert.equal(repoFor("/p"), repoFor("/p")); assert.notEqual(repoFor("/p"), repoFor("/q"));
});
test("extension hook blocks <50 ms and snapshots in the background", async () => {
  const { d, f } = setup(); writeFileSync(f, "x");
  let hook: any; ext({ on: (_n: string, h: any) => { hook = h; }, registerCommand() {} } as any);
  const t = performance.now(); hook({ toolName: "write", toolCallId: "c1", input: { path: f }, isError: false }, { cwd: d, sessionManager: { getSessionId: () => "sx" } });
  const ms = performance.now() - t; assert.ok(ms < 50, `blocked ${ms} ms`); console.log(`hook blocking: ${ms.toFixed(2)} ms`);
  for (let i = 0; i < 50 && !(await list(repoFor(d))).length; i++) await new Promise((r) => setTimeout(r, 100)); assert.equal((await list(repoFor(d))).length, 1);
});
