import assert from "node:assert/strict";
import test from "node:test";
import { coverageFor } from "../frontend/src/knowledge/index-coverage.js";

test("document coverage shows the real missing count and never rounds a partial index to 100%", () => {
  assert.equal(coverageFor(12840, 12792).note, "48 missing");
  assert.equal(coverageFor(12840, 12792).label, "99.6");
  assert.equal(coverageFor(100000, 99999).label, ">99.9");
  assert.equal(coverageFor(100000, 1).label, "<0.1");
  assert.equal(coverageFor(10, 0).percent, 0);
  assert.equal(coverageFor(10, 10).complete, true);
});
test("empty, inconsistent and missing counts never claim a healthy index", () => {
  for (const item of [coverageFor(0,0), coverageFor(10,11), coverageFor(10,-1), coverageFor(10), coverageFor()]) {
    assert.equal(item.percent, undefined);
    assert.equal(item.complete, false);
  }
});
