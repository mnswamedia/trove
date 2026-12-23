import assert from "node:assert/strict";
import { test } from "node:test";

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.__WORKER_URL__ = ""; // set by the build
const { pickEvictions } = await import("../../src/services/offline.js");

test("removes the oldest automatic copies and never a download", () => {
  const rows = [
    { path: "new", size: 40, usedAt: 3 }, { path: "old", size: 40, usedAt: 1 }, { path: "middle", size: 40, usedAt: 2 },
    { path: "mine", size: 500, usedAt: 0, pinned: true }
  ];
  assert.deepEqual(pickEvictions(rows, 0, 200), []);
  assert.deepEqual(pickEvictions(rows, 40, 100), ["old", "middle"]);
});
