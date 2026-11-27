// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { roadmapDots } from "./roadmap_dots.ts";

const open = (o = {}) => ({ done: false, ...o });
test("roadmapDots: your open item ···, only agent rows ··, only archived ·, empty none", () => {
  assert.equal(roadmapDots([]), "");
  assert.equal(roadmapDots([open()]), "…");
  assert.equal(roadmapDots([open({ llm: true }), open()]), "…");
  assert.equal(roadmapDots([open({ llm: true }), open({ llm: true })]), "‥");
  assert.equal(roadmapDots([{ done: true }, open({ llm: true })]), "‥");
  assert.equal(roadmapDots([{ done: true }, { done: false, suggested: true }]), "·");
  assert.equal(roadmapDots([{ done: true }]), "·");
});
