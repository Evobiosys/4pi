// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { check, findCore, inactiveReason } from "./rm-guard.ts";

const BUNDLED = "/b/guards/rm_guard_core.py", HOME_CORE = "/h/.claude/guards/rm_guard_core.py";

test("findCore: env, then bundled, then ~/.claude", () => {
  const has = (...ps: string[]) => (p: string) => ps.includes(p);
  assert.equal(findCore({ PI_RM_GUARD_CORE: "/e/core.py" }, BUNDLED, "/h", has("/e/core.py", BUNDLED, HOME_CORE)), "/e/core.py");
  assert.equal(findCore({ PI_RM_GUARD_CORE: "/e/core.py" }, BUNDLED, "/h", has(BUNDLED, HOME_CORE)), BUNDLED);
  assert.equal(findCore({}, BUNDLED, "/h", has(HOME_CORE)), HOME_CORE);
  assert.equal(findCore({}, BUNDLED, "/h", has()), undefined);
});

test("inactiveReason: missing core, python3 or trash is named, never silent", () => {
  const all = () => true;
  assert.match(inactiveReason(undefined, all) ?? "", /no rm_guard_core\.py/);
  assert.match(inactiveReason("/c.py", (c) => c !== "python3") ?? "", /python3/);
  assert.match(inactiveReason("/c.py", (c) => c !== "trash") ?? "", /trash/);
  assert.equal(inactiveReason("/c.py", all), null);
});

test("check with the bundled core: rm outside scratch is rewritten, rm -rf * blocked, scratch allowed", () => {
  const core = findCore({}, new URL("./guards/rm_guard_core.py", import.meta.url).pathname, "/nonexistent");
  assert.ok(core);
  assert.equal(check("rm foo.txt", core).action, "rewrite");
  assert.equal(check("rm -rf *", core).action, "block");
  assert.equal(check("rm -rf /tmp/x", core).action, "allow");
  assert.equal(check("rm foo.txt", "/nonexistent/core.py").action, "allow")   // unreadable core: the tool_call path never throws;
});
