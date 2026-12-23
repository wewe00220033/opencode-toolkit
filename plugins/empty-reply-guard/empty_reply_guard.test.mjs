import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "empty-reply-"));
process.env.EMPTY_REPLY_GUARD_LOG = path.join(dir, "log"); process.env.EMPTY_REPLY_GUARD_LOCK_DIR = path.join(dir, "locks");
const { default: plugin } = await import("./index.js");
let seq = 0;

/** A chat whose last reply is `reply`; the card is answered with `answer`. Returns what the add-on did. */
async function run({ options = { provider: "my-host" }, provider = "my-host", reply = {}, answer = "revert_edit", parentID, after = [{ type: "idle", outcome: "completed" }] } = {}) {
  const n = ++seq, did = [], hooks = {};
  const messages = [{ id: `u${n}`, type: "user", text: "write the report", model: { providerID: provider } },
    { id: `a${n}`, type: "assistant", model: { providerID: provider }, time: { completed: 1 }, content: [], ...reply }, ...after];
  const session = { hook: async (name, fn) => { hooks[name] = fn; }, get: async () => ({ id: `s${n}`, parentID }), context: async () => messages,
    form: { create: async (f) => { did.push(["card", f.fields[0].options.length]); return { id: f.id }; }, get: async () => ({ status: "answered", answer: { q0: answer } }) },
    revert: { stage: async (r) => { did.push(["back", r.messageID === `u${n}`, r.files]); }, commit: async () => did.push(["commit"]) }, synthetic: async () => did.push(["note"]) };
  const off = await plugin.setup({ options, session });
  await hooks["experimental.idle"]?.({ sessionID: `s${n}` });
  off?.();
  return did;
}

test("empty reply: one card, then back to your message without touching files", async () => {
  assert.deepEqual(await run(), [["card", 2], ["back", true, false]]);
});
test("ending the chat removes the failed step", async () => {
  assert.deepEqual(await run({ answer: "end_session" }), [["card", 2], ["back", true, false], ["commit"], ["note"]]);
});
test("OpenCode 2.6.7: it retries an empty reply twice by itself, then gives up; the card still points at your message", async () => {
  assert.deepEqual(await run({ after: [{ type: "synthetic", text: "Continue" }, { id: "a-last", type: "assistant", model: { providerID: "my-host" }, content: [], time: { completed: 2 } },
    { type: "idle", outcome: "failed", error: { type: "empty-response", message: "Response remained empty after two continuations" } }] }), [["card", 2], ["back", true, false]]);
});
test("a blocked reply counts too", async () => {
  assert.equal((await run({ reply: { error: { code: "content_policy_block", message: "x" } } }))[0][0], "card");
});
test("a normal reply, another provider, a worker chat, or no provider set: nothing happens", async () => {
  assert.deepEqual(await run({ reply: { content: [{ type: "text", text: "done" }] } }), []);
  assert.deepEqual(await run({ provider: "other-host" }), []);
  assert.deepEqual(await run({ parentID: "s0" }), []);
  assert.deepEqual(await run({ options: {} }), []);
});
