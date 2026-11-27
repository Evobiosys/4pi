// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { genModelRef } from "./gen_config.ts";

test("genModelRef: field generation is off unless BOTH PI_GEN_PROVIDER and PI_GEN_MODEL are set", () => {
  assert.equal(genModelRef({}), undefined);
  assert.equal(genModelRef({ PI_GEN_PROVIDER: "p" }), undefined);
  assert.equal(genModelRef({ PI_GEN_MODEL: "m" }), undefined);
  assert.equal(genModelRef({ PI_GEN_PROVIDER: " ", PI_GEN_MODEL: "m" }), undefined);
  assert.deepEqual(genModelRef({ PI_GEN_PROVIDER: "p", PI_GEN_MODEL: "org/m" }), { provider: "p", model: "org/m" });
});
