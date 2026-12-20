// Smoke test: functions/index.js must load and export its functions. Catches firebase-admin /
// firebase-functions upgrades that break the imports (nothing else exercises them before a deploy).
// Run: node --test functions/index.load.test.cjs   (needs `npm --prefix functions ci` first)
const test = require("node:test");
const assert = require("node:assert");

test("functions/index.js loads and exports functions", () => {
  process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "demo-load-test";
  const mod = require("./index.js");
  assert.ok(Object.keys(mod).length > 0, "expected at least one exported function");
});
