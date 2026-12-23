// v2.6 (2026-12-21): offline test for the orchestrator_models repeat guard.
import "./test-env.mjs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.ORCHESTRATOR_CAP_CACHE_PATH = path.join(os.tmpdir(), `orch-cap-cache-${process.pid}.json`);
const {
  MODELS_REPEAT_WINDOW_MS,
  PLUGIN_BUILD_ID,
  checkModelsRepeat,
  formatModelsRepeatNotice,
} = await import("./index.js");

test("v2.6: first call is never a repeat", () => {
  const c = new Map();
  assert.deepEqual(checkModelsRepeat(c, "s1||", "a,b", 1000), { repeat: false });
  assert.equal(PLUGIN_BUILD_ID, "v2.7-2026-12-22");
});

test("v2.6: same key + same fingerprint inside window is a repeat", () => {
  const c = new Map();
  checkModelsRepeat(c, "s1||", "a,b", 1000);
  const r = checkModelsRepeat(c, "s1||", "a,b", 1000 + 22_000);
  assert.equal(r.repeat, true);
  assert.equal(r.ageMs, 22_000);
});

test("v2.6: changed models, other session, other filter, or after window are NOT repeats", () => {
  const c = new Map();
  checkModelsRepeat(c, "s1||", "a,b", 0);
  assert.equal(checkModelsRepeat(c, "s1||", "a,b,c", 1000).repeat, false, "model list changed");
  assert.equal(checkModelsRepeat(c, "s2||", "a,b,c", 1000).repeat, false, "other session");
  assert.equal(checkModelsRepeat(c, "s1|team-host|", "a,b,c", 1000).repeat, false, "other filter");
  assert.equal(checkModelsRepeat(c, "s1||", "a,b,c", 1000 + MODELS_REPEAT_WINDOW_MS + 1).repeat, false, "window expired");
});

test("v2.6: repeat notice still lists every visible full_id", () => {
  const res = {
    visible_by_provider: {
      "my-proxy": { models: [{ full_id: "my-proxy/acme/main-model" }] },
      "review-host": { models: [{ full_id: "review-host/review-model" }, { full_id: "review-host/writer-model" }] },
    },
  };
  const txt = formatModelsRepeatNotice(res, 22_400);
  assert.match(txt, /22s ago/);
  assert.match(txt, /Visible full_ids \(3\)/);
  for (const id of ["my-proxy/acme/main-model", "review-host/review-model", "review-host/writer-model"]) {
    assert.ok(txt.includes(id), id);
  }
});

test("v2.6: cache stays bounded", () => {
  const c = new Map();
  for (let i = 0; i < 260; i++) checkModelsRepeat(c, `s${i}||`, "a", i);
  assert.ok(c.size <= 201);
});
