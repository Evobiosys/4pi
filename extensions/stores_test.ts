// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dedupeApprovals, loadApprovals } from "./stores.ts";

const dir = () => mkdtempSync(join(tmpdir(), "stores-"));
const E = (o: object) => ({ provider: "p", id: "m", tiers: [], flags: [], at: "2026-10-01", ...o });

test("dedupeApprovals: newest at wins, tiers/flags union, newest note; flat provider-wide scope stays apart", () => {
  const r = dedupeApprovals([
    E({ tiers: ["s"], flags: ["eu"], at: "2026-10-10", note: "old" }),
    E({ tiers: ["h"], flags: ["zdr"], at: "2026-10-12", note: "new" }),
    E({ tiers: ["s"], at: "2026-10-11", note: "" }),
    E({ id: "*" }), E({ id: "*", flags: ["green"] }), E({ id: "*", at: "2026-10-05" }),
  ]);
  assert.equal(r.merged, 3);
  assert.deepEqual(r.list[0], E({ tiers: ["s", "h"], flags: ["eu", "zdr"], at: "2026-10-12", note: "new" }));
  assert.equal(r.list.length, 3);                                                    // m, flat *, green *
  assert.equal(r.list.find((x) => x.id === "*" && !x.flags?.length)?.at, "2026-10-05");
  // an empty newest note falls back to the older non-empty one
  assert.equal(dedupeApprovals([E({ at: "2026-10-01", note: "keep" }), E({ at: "2026-10-02" })]).list[0].note, "keep");
});

test("loadApprovals: duplicates merged on load, backup + single write-back; conflicting approved/unapproved entries are not mixed", () => {
  const d = dir(), path = join(d, "a.json");
  writeFileSync(path, JSON.stringify({
    approved: [E({ tiers: ["s"], at: "2026-10-10" }), E({ tiers: ["o"], at: "2026-10-12" })],
    unapproved: [E({ tiers: ["s"], at: "2026-10-11" }), E({ id: "x", flags: ["eu"] })],
    note: "n",
  }));
  const l = loadApprovals(path);
  assert.equal(l.data.approved.length, 1);
  assert.deepEqual(l.data.approved[0].tiers, ["s", "o"]);
  assert.equal(l.data.unapproved.length, 2);                                       // approved s vs unapproved s: both kept (query resolves it)
  assert.deepEqual(l.data.unapproved[0].tiers, ["s"]);
  assert.match(l.problems.join("\n"), /merged 1 duplicate approval entry/);
  const baks = readdirSync(d).filter((f) => f.startsWith("a.json.bak."));
  assert.equal(baks.length, 1);
  assert.equal(JSON.parse(readFileSync(join(d, baks[0]), "utf8")).approved.length, 2);   // backup = pre-merge file
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).approved, l.data.approved);
  // second load: clean file, no further backup, no problems
  const again = loadApprovals(path);
  assert.deepEqual(again.problems, []);
  assert.equal(readdirSync(d).filter((f) => f.startsWith("a.json.bak.")).length, 1);
});

test("loadApprovals: legacy migration + duplicates still produce one backup; clean file is untouched; corrupt entries dropped", () => {
  const d = dir(), path = join(d, "a.json");
  writeFileSync(path, JSON.stringify({ approved: [E({ tiers: ["s"] }), E({ tiers: ["h"] }), { nonsense: 1 }, E({ id: undefined })] }));
  const l = loadApprovals(path);
  assert.deepEqual(l.data.approved.map((x) => x.tiers), [["s", "h"]]);
  assert.equal(readdirSync(d).filter((f) => f.startsWith("a.json.bak.")).length, 1);
  assert.match(l.problems.join("\n"), /migrated/);
  assert.match(l.problems.join("\n"), /merged 1/);
  const clean = join(d, "c.json");
  writeFileSync(clean, JSON.stringify({ approved: [E({ tiers: ["s"] })], unapproved: [], note: "" }));
  assert.deepEqual(loadApprovals(clean).problems, []);
  assert.ok(!readdirSync(d).some((f) => f.startsWith("c.json.bak.")));
  assert.ok(existsSync(clean));
});
