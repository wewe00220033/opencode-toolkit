import test from "node:test"; import assert from "node:assert/strict";
import { gate, enforce, REFUSAL, RULE } from "../steps.mjs";
const call = (messageID, tool, input = {}, more = {}) => ({ sessionID: "A", messageID, tool, input, ...more }), list = (...states) => ({ todos: states.map((status, i) => ({ content: "s" + i, status })) });
const fresh = (can = true) => { const g = gate(); g.ready("A", can); return g; };
test("the first change waits for a step list, and reading never does", () => {
  const g = fresh(); assert.equal(g.check(call("1", "read")), null); assert.equal(g.check(call("2", "edit")), REFUSAL);
  assert.equal(g.check(call("3", "todowrite", list("in_progress", "pending"))), null); assert.equal(g.check(call("4", "edit")), null); assert.equal(g.check(call("5", "shell")), null);
});
test("one command alone is fine, the second one needs a list", () => { const g = fresh(); assert.equal(g.check(call("1", "shell")), null); assert.equal(g.check(call("2", "shell")), REFUSAL); });
test("a stubborn model is refused three times, then its work goes on", () => {
  const g = fresh(); assert.deepEqual([["1", "edit"], ["1", "write"], ["2", "edit"], ["3", "edit"], ["4", "edit"], ["5", "write"]].map((c) => g.check(call(...c))), [REFUSAL, REFUSAL, REFUSAL, REFUSAL, null, null]);
});
test("never blocks a helper chat, a chat without the steps tool, or calls inside a script", () => {
  assert.equal(fresh(false).check(call("1", "edit")), null); assert.equal(gate().check(call("1", "edit")), null); assert.equal(fresh().check(call("1", "edit", {}, { codemode: true })), null);
});
test("one reminder when work was done after the last list and steps are still open", () => {
  const g = fresh(); g.check(call("1", "todowrite", list("in_progress", "pending"))); assert.equal(g.stale("A"), null);                         // ماعملش حاجة بعد القايمة: ممكن مستني رد المالك
  g.check(call("2", "edit")); assert.deepEqual(g.stale("A").map((s) => s.text), ["s0", "s1"]); assert.equal(g.stale("A"), null);
  g.end("A"); g.ready("A", true); assert.equal(g.check(call("3", "edit")), REFUSAL);                                                           // رد جديد، خطوات جديدة
  const h = fresh(); h.check(call("1", "todowrite", list("in_progress"))); h.check(call("2", "edit")); h.check(call("3", "todowrite", list("completed"))); assert.equal(h.stale("A"), null);
});
test("a future OpenCode without one of the official places keeps the rest working", async () => {
  const quiet = async (work) => { try { return await work(); } catch {} }, hooks = {}, sent = [];
  const ctx = (missing) => ({ session: { hook: async (name, fn) => { if (name === missing) throw new Error("unknown hook"); hooks[name] = fn; }, synthetic: async (x) => { sent.push(x); } } });
  const s = await enforce(ctx("experimental.idle"), async () => false, quiet), system = []; await hooks.context({ sessionID: "A", tools: { todowrite: {} }, system });
  assert.equal(system[0].text, RULE); assert.equal(s.check(call("1", "edit")), REFUSAL); s.stopped("A", "session.execution.succeeded"); await hooks.context({ sessionID: "A", tools: {}, system }); assert.equal(system.length, 1); assert.equal(s.check(call("2", "edit")), null);
  const w = await enforce(ctx(), async () => false, quiet); await hooks.context({ sessionID: "A", tools: { todowrite: {} }, system: [] }); w.check(call("1", "todowrite", list("in_progress"))); w.check(call("2", "edit"));
  await hooks["experimental.idle"]({ sessionID: "A", background: [{ kind: "shell", sessionID: "A" }] }); assert.equal(sent.length, 0); await hooks["experimental.idle"]({ sessionID: "A", background: [] }); await hooks["experimental.idle"]({ sessionID: "A", background: [] }); assert.equal(sent.length, 1);
  const none = await enforce(ctx("context"), async () => false, quiet); assert.equal(none.check(call("1", "edit")), null);
});
