// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test order_open_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { orderOpen } from "./roadmap_blocks.ts";

test("orderOpen: agent rows (#aigen / auto:) sit above manual rows; manual order kept, newest manual lowest", () => {
  const ex = ["- [ ] manual old", "- [ ] #aigen agent one", "- [ ] manual new", "- [ ] #loose auto: agent two"];
  assert.deepEqual(orderOpen(ex, [], []), ["- [ ] #aigen agent one", "- [ ] #loose auto: agent two", "- [ ] manual old", "- [ ] manual new"]);
});
test("orderOpen: pins stay first, #omega last, new typed bottom row is the lowest manual", () => {
  const ex = ["- [ ] #pin pinned", "- [ ] manual", "- [ ] #aigen agent", "- [ ] #omega tail"];
  assert.deepEqual(orderOpen(ex, [], ["- [ ] typed now"]), ["- [ ] #pin pinned", "- [ ] #aigen agent", "- [ ] manual", "- [ ] typed now", "- [ ] #omega tail"]);
});
