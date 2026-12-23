// Offline tests: node --test action_first_guard.test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const LOG = path.join(os.tmpdir(), `action_first_guard_test_${process.pid}.log`);
process.env.ACTION_FIRST_GUARD_LOG = LOG;
const { default: plugin, detectEmptyPromise } = await import("./index.js");
test.after(() => fs.rmSync(LOG, { force: true }));
const user = { type: "user", text: "check the project" }, said = (text, providerID = "p1", id = "m1") => ({ type: "assistant", id, model: { providerID }, content: [{ type: "text", text }] });

async function start(options, messages, session = { id: "s" }) {
  const hooks = [], sent = [];
  await plugin.setup({ options, session: { hook: async (name, fn, opts) => { hooks.push({ name, fn, opts }); }, get: async () => ({ data: session }), context: async () => messages, synthetic: async (m) => { sent.push(m); } } });
  return { hooks, sent, idle: () => hooks.find((h) => h.name === "experimental.idle").fn({ sessionID: "s" }) };
}

test("does nothing until providers are named", async () => {
  assert.equal((await start({}, [])).hooks.length, 0);
});

test("adds its rule to each named provider", async () => {
  const { hooks } = await start({ providers: ["p1", "p2"] }, []);
  assert.deepEqual(hooks.filter((h) => h.name === "context").map((h) => h.opts.providerID), ["p1", "p2"]);
});

test("a promise with no tool call gets one nudge", async () => {
  const a = await start({ providers: ["p1"] }, [user, said("Let me check the files")]);
  await a.idle(); await a.idle();
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].metadata.source, "action-first-guard");
});

test("a finished answer, a question, another provider and a worker chat are left alone", async () => {
  for (const [messages, session] of [[[user, said("All 12 tests pass.")]], [[user, said("Which option do you want?")]], [[user, said("Let me check the files", "other")]], [[user, said("Let me check the files")], { id: "s", parentID: "x" }]]) {
    const a = await start({ providers: ["p1"] }, messages, session);
    await a.idle();
    assert.equal(a.sent.length, 0);
  }
  assert.equal(detectEmptyPromise("خليني أشوف الملفات"), true);
});
