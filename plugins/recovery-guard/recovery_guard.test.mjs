// Offline tests: node --test recovery_guard.test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const LOG = path.join(os.tmpdir(), `recovery_guard_test_${process.pid}.log`);
process.env.RECOVERY_GUARD_LOG = LOG;
const { default: plugin } = await import("./index.js");
test.after(() => fs.rmSync(LOG, { force: true }));
const BLOCKED = { type: "provider.error", status: 502, message: "empty_response: the stream ended with no text", response: { body: "" } };

async function start(options, sessions = {}) {
  const hooks = {};
  const dispose = await plugin.setup({ options, session: { hook: async (name, fn, opts) => { hooks[name] = { fn, opts }; }, get: async ({ sessionID }) => ({ data: sessions[sessionID] }), context: async () => [] } });
  return { hooks, dispose };
}
const retry = (sessionID, error, providerID = "my-provider") => ({ sessionID, model: { providerID, id: "m" }, attempt: 2, error, decision: { retry: true, delay: 1000 } });

test("does nothing until a provider is named", async () => {
  assert.deepEqual((await start({})).hooks, {});
});

test("listens to the named provider only", async () => {
  const { hooks, dispose } = await start({ provider: "my-provider" });
  assert.deepEqual([hooks.context.opts, hooks.retry.opts], [{ providerID: "my-provider" }, { providerID: "my-provider" }]);
  dispose();
});

test("stops useless retries of a blocked or empty reply, and nothing else", async () => {
  const { hooks, dispose } = await start({ provider: "my-provider" }, { ses_a: { id: "ses_a" }, ses_child: { id: "ses_child", parentID: "ses_a" } });
  const decide = async (ev) => { await hooks.retry.fn(ev); return ev.decision.retry; };
  assert.equal(await decide(retry("ses_a", BLOCKED)), false, "blocked reply");
  assert.equal(await decide(retry("ses_a", { type: "provider.network", message: "ECONNRESET" })), true, "network error keeps its retry");
  assert.equal(await decide(retry("ses_child", BLOCKED)), true, "worker chats are left alone");
  assert.equal(await decide(retry("ses_unknown", BLOCKED)), true, "an unknown chat is left alone");
  assert.equal(await decide(retry("ses_a", BLOCKED, "another")), true, "another provider is left alone");
  dispose();
});

test("adds its working rules once", async () => {
  const { hooks, dispose } = await start({ provider: "my-provider" }), ev = { system: [] };
  await hooks.context.fn(ev); await hooks.context.fn(ev);
  assert.equal(ev.system.length, 1);
  dispose();
});

test("knows OpenCode 2.6.7's own name for an empty reply", async () => {
  const { isTerminalProviderError } = await import("./guard_core.mjs");
  assert.equal(isTerminalProviderError("empty-response", "Response remained empty after two continuations"), true);
  assert.equal(isTerminalProviderError("provider.network", "ECONNRESET"), false);
});
