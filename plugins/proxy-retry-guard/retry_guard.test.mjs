// Offline tests: node --test retry_guard.test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const LOG = path.join(os.tmpdir(), `proxy_retry_guard_test_${process.pid}.log`);
process.env.PROXY_RETRY_GUARD_LOG = LOG;
const { default: plugin } = await import("./index.js");

const TEXT = "turn_budget_exhausted: Turn exceeded its 240s budget (elapsed 240.2s, phase initial, cause hard_deadline)";
const BUDGET = { type: "provider.error", status: 504, message: TEXT, response: { body: JSON.stringify({ error: { message: TEXT, code: "504" } }) } };
// Text and type of the 503 stored by OpenCode on 2026-12-21/22, with the local address shortened.
const GATEWAY_TEXT = "gateway.ServiceUnavailableError: ProviderException - proxy_gateway_unavailable: pool /acquire failed: Server error '503 Service Unavailable' for url 'http://127.0.0.1pool/acquire'";
const GATEWAY = { type: "provider.internal", status: 503, message: GATEWAY_TEXT, response: { body: JSON.stringify({ error: { message: GATEWAY_TEXT, code: "503" } }) } };
const NETWORK = { type: "provider.network", message: "ECONNRESET" };
const stops = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8") : "").split("\n").filter((l) => l.includes('"retry_stopped"')).map((l) => JSON.parse(l));

async function load() {
  let reg = null;
  const calls = [];
  // Any session API other than hook() would throw, which proves the guard never looks up or touches a session.
  const ctx = { options: { provider: "my-proxy" }, app: { version: "2.6.6" }, session: { hook: async (name, fn, opts) => { calls.push(name); reg = { fn, opts }; } } };
  const dispose = await plugin.setup(ctx);
  assert.deepEqual(calls, ["retry"]);
  return { ...reg, dispose };
}

// Same loop as OpenCode 2.6.6: the counter starts at 1 on every step, the hook sees the number of the next attempt,
// provider errors get up to 10 retries. Returns how many requests were sent.
async function runStep(hook, errorAt, over = {}) {
  let attempt = 1;
  for (;;) {
    const error = errorAt(attempt);
    if (!error || attempt > 10) return attempt;
    attempt += 1;
    const ev = { sessionID: "ses_t", agent: "build", model: { id: "acme/main-model", providerID: "my-proxy" }, error, attempt, decision: { retry: true, delay: 2000 }, ...over };
    if (hook.opts.providerID === ev.model?.providerID) await hook.fn(ev);
    if (!ev.decision.retry) return attempt - 1;
  }
}

test("registers only the retry hook, filtered to my-proxy", async () => {
  assert.deepEqual((await load()).opts, { providerID: "my-proxy" });
});

test("a turn that always exhausts its budget is sent twice instead of 11 times", async () => {
  const hook = await load();
  assert.equal(await runStep({ ...hook, fn: () => {} }, () => BUDGET), 11, "OpenCode default without the guard");
  const before = stops().length;
  assert.equal(await runStep(hook, () => BUDGET), 2);
  assert.deepEqual(stops().slice(before).map((e) => [e.sessionID, e.attempt]), [["ses_t", 3]]);
  assert.equal(await runStep(hook, () => BUDGET), 2, "the next step gets its own single retry");
});

test("the one allowed retry can still succeed", async () => {
  assert.equal(await runStep(await load(), (n) => (n === 1 ? BUDGET : null)), 2);
});

test("never more than two budget timeouts, even with fast errors in between", async () => {
  const seq = [BUDGET, NETWORK, BUDGET, BUDGET];
  assert.equal(await runStep(await load(), (n) => seq[n - 1]), 3);
});

test("other errors keep OpenCode's default retries", async () => {
  const hook = await load();
  const others = [
    NETWORK,
    { type: "provider.error", status: 503, message: "no_healthy_proxy: pool returned no proxy" },
    { type: "provider.error", status: 429, message: "rate limited" },
    { type: "provider.error", status: 504, message: "stream_idle_timeout: no data for 120s" },
    { type: "provider.error", status: 504, message: "Turn exceeded the maximum number of steps" },
    { type: "provider.error", status: 422, message: TEXT },
  ];
  for (const error of others) assert.equal(await runStep(hook, () => error), 11, error.message);
});

test("504 is recognised from the status or from the response body", async () => {
  const hook = await load();
  for (const error of [
    { status: 504, message: TEXT },
    // Text the gateway really sends for this 504 (proxy log, 2026-12-21 23:51:23).
    { type: "provider.error", status: 504, message: "gateway.Timeout: ProviderException - turn_budget_exhausted: Turn exceeded its 2s budget (elapsed 2.1s, phase initial, cause hard_deadline)" },
    { status: 504, message: "Turn exceeded its 240s budget" },
    { message: "upstream error", response: { body: BUDGET.response.body } },
    { status: 504, message: "Gateway error", response: { body: "turn_budget_exhausted (plain text)" } },
  ]) assert.equal(await runStep(hook, () => error), 2);
});

test("other providers are untouched, even if the provider filter were ignored", async () => {
  const hook = await load();
  for (const providerID of ["team-host", "other-host", "third-host", "arena", "another", "MY-PROXY", undefined]) {
    const decision = { retry: true, delay: 2000 };
    const ev = { sessionID: "s", model: { providerID }, error: BUDGET, attempt: 9, decision };
    await hook.fn(ev);
    assert.equal(ev.decision, decision);
  }
});

test("fails open: odd input never throws and never changes the decision", async () => {
  const hook = await load();
  const model = { providerID: "my-proxy" };
  const decision = Object.freeze({ retry: true, delay: 2000 });
  const throwing = { model, attempt: 3, decision, get error() { throw new Error("boom"); } };
  const cases = [undefined, null, {}, { model }, { model, decision }, throwing,
    { model, decision, attempt: 3 }, { model, decision, attempt: 3, error: null }, { model, decision, attempt: 3, error: "text" },
    { model, decision, error: BUDGET }, { model, decision, attempt: "3", error: BUDGET }, { model, decision, attempt: NaN, error: BUDGET },
    Object.freeze({ model, decision, attempt: 3, error: BUDGET })];
  for (const ev of cases) {
    assert.doesNotThrow(() => hook.fn(ev));
    if (ev?.decision) assert.equal(ev.decision, decision);
  }
  const already = { retry: false };
  const ev = { model, decision: already, attempt: 5, error: BUDGET };
  hook.fn(ev);
  assert.equal(ev.decision, already);
});

test("answers synchronously, so it cannot delay a retry", async () => {
  const hook = await load();
  const ev = { model: { providerID: "my-proxy" }, decision: { retry: true, delay: 1 }, attempt: 3, error: BUDGET };
  assert.equal(hook.fn(ev), undefined);
  assert.deepEqual(ev.decision, { retry: false });
});

test("a disposed instance is inert, and setup survives a missing hook API", async () => {
  const hook = await load();
  hook.dispose();
  assert.equal(await runStep(hook, () => BUDGET), 11);
  await assert.doesNotReject(plugin.setup({}));
  await assert.doesNotReject(plugin.setup({ session: { hook: async () => { throw new Error("unknown hook"); } } }));
});

test("503 proxy_gateway_unavailable: one retry is allowed, then it stops with its own reason", async () => {
  const hook = await load();
  const model = { id: "acme/main-model", providerID: "my-proxy" };
  const decide = (attempt) => {
    const ev = { sessionID: "ses_child", model, error: GATEWAY, attempt, decision: { retry: true, delay: 2000 } };
    assert.equal(hook.fn(ev), undefined);
    return ev.decision;
  };
  const before = stops().length;
  assert.deepEqual(decide(2), { retry: true, delay: 2000 });
  assert.equal(stops().length, before);
  for (const attempt of [3, 4, 9]) assert.deepEqual(decide(attempt), { retry: false });
  assert.deepEqual(stops().slice(before).map((e) => [e.reason, e.attempt]), [3, 4, 9].map((n) => ["proxy_gateway_unavailable", n]));
  assert.equal(await runStep(hook, () => GATEWAY), 2);
  assert.equal(await runStep(hook, (n) => (n === 1 ? GATEWAY : null)), 2, "the allowed retry can succeed");
});

test("503 is recognised from the text variants, the response body, and mixed with budget timeouts", async () => {
  const hook = await load();
  for (const error of [
    { status: 503, message: "No healthy proxies available" },
    { status: 503, message: "Service Unavailable", response: { body: '{"detail":"No healthy proxies available"}' } },
    { message: "upstream error", response: { body: GATEWAY.response.body } },
  ]) assert.equal(await runStep(hook, () => error), 2);
  const before = stops().length;
  assert.equal(await runStep(hook, (n) => (n === 1 ? GATEWAY : BUDGET)), 2);
  assert.equal(await runStep(hook, (n) => (n === 1 ? BUDGET : GATEWAY)), 2);
  assert.deepEqual(stops().slice(before).map((e) => e.reason), ["turn_budget_exhausted", "proxy_gateway_unavailable"]);
});

test("other 503s, the right text on another status, and other providers keep the default retries", async () => {
  const hook = await load();
  for (const error of [
    { type: "provider.internal", status: 503, message: "Service Unavailable" },
    { type: "provider.internal", status: 503, message: "upstream_service_unavailable: overloaded" },
    { type: "provider.error", status: 503, message: TEXT },
    { type: "provider.error", status: 504, message: GATEWAY_TEXT },
    { type: "provider.error", status: 500, message: GATEWAY_TEXT },
  ]) assert.equal(await runStep(hook, () => error), 11, `${error.status} ${error.message}`);
  for (const providerID of ["team-host", "other-host", "third-host", "arena", "another", undefined]) {
    const decision = { retry: true, delay: 2000 };
    const ev = { sessionID: "s", model: { providerID }, error: GATEWAY, attempt: 9, decision };
    await hook.fn(ev);
    assert.equal(ev.decision, decision);
  }
});

// ---- hints from the proxy, and the card after the final stop ----
// The text the proxy really sent on 2026-12-23 00:41; the gateway appends its own words after the hint.
const hinted = (why, sec) => ({ type: "provider.internal", status: 503, message: `gateway.ServiceUnavailableError: ProviderException - proxy_gateway_unavailable: pool /acquire failed reason=${why} retry_after_sec=${sec}. Received Model Group=x` });
const model = { id: "acme/main-model", providerID: "my-proxy" };
const ask = (hook, sessionID, attempt, error) => { const ev = { sessionID, model, error, attempt, decision: { retry: true, delay: 2000 } }; hook.fn(ev); return ev.decision; };

test("a refilling pool: waits as long as the proxy asks (spread by up to 2s) and goes past the old limit", async () => {
  const hook = await load();
  for (const attempt of [2, 3, 4, 5, 6, 7]) {
    const { retry, delay } = ask(hook, "ses_wait", attempt, hinted("pool_refreshing", 18));
    assert.ok(retry && delay >= 18_000 && delay <= 20_000, `${attempt}: ${delay}`);
  }
  assert.deepEqual(ask(hook, "ses_wait", 8, hinted("pool_refreshing", 18)), { retry: false });
  assert.equal(await runStep(hook, (n) => (n <= 4 ? hinted("pool_refreshing", 5) : null)), 5, "it finishes by itself once the pool is back");
});

test("an empty pool and a ping burst have their own limits, and a huge hint is cut to a minute", async () => {
  const hook = await load();
  assert.equal(await runStep(hook, () => hinted("pool_exhausted", 20)), 5);
  assert.equal(await runStep(hook, () => hinted("ping_burst_throttled", 5)), 3);
  assert.ok(ask(hook, "ses_big", 2, hinted("pool_refreshing", 9999)).delay <= 62_000);
  for (const error of [{ ...hinted("pool_refreshing", 5), status: 500 }, hinted("something_new", 5)]) {
    const d = ask(hook, "ses_other", 2, error); assert.equal(d.delay, 2000, "unknown hint or status: OpenCode's own delay stays");
  }
});

test("no retry starts later than five minutes after the first error, and a new step starts a new clock", async (t) => {
  const hook = await load();
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  assert.equal(ask(hook, "ses_clock", 2, hinted("pool_refreshing", 20)).retry, true);
  t.mock.timers.tick(270_000); assert.equal(ask(hook, "ses_clock", 3, hinted("pool_refreshing", 20)).retry, true);
  t.mock.timers.tick(20_000); assert.equal(ask(hook, "ses_clock", 4, hinted("pool_refreshing", 20)).retry, false);
  assert.equal(ask(hook, "ses_clock", 2, hinted("pool_refreshing", 20)).retry, true, "next step");
});

test("every retry of a budget timeout still counts, also after waiting for the pool", async () => {
  const hook = await load();
  assert.equal(await runStep(hook, (n) => (n <= 2 ? hinted("pool_refreshing", 5) : BUDGET)), 3);
});

/** A small OpenCode: sessions, forms and one event stream per plugin instance. */
async function app(sessions, instances = 1) {
  const seen = { forms: [], said: [] }, feeds = [], hooks = [];
  for (let i = 0; i < instances; i++) {
    const queue = []; let wake = () => {};
    feeds.push((ev) => { queue.push(ev); wake(); });
    await plugin.setup({
      options: { provider: "my-proxy" },
      session: {
        hook: async (_, fn, opts) => { hooks.push({ fn, opts }); },
        get: async ({ sessionID }) => ({ data: sessions[sessionID] }),
        form: { create: async (f) => { const form = { ...f, id: `frm_${seen.forms.length + 1}_${f.sessionID}` }; seen.forms.push(form); return { data: form }; } },
        synthetic: async (m) => { seen.said.push(m); },
      },
      event: { subscribe: async function* () { for (;;) { while (queue.length) yield queue.shift(); await new Promise((r) => { wake = r; }); } } },
    });
  }
  const send = async (type, data) => { feeds.forEach((f) => f({ type, data })); await new Promise((r) => setTimeout(r, 15)); };
  const giveUp = async (sid) => { assert.equal(ask(hooks[0], sid, 6, hinted("pool_exhausted", 20)).retry, false); await send("session.execution.failed", { sessionID: sid }); };
  return { ...seen, send, giveUp };
}

test("final stop: one Arabic card in the owner's chat, even with two instances, and «كمّل» goes on once", async () => {
  const a = await app({ ses_root: { id: "ses_root", time: { busy: 1 } } }, 2);
  await a.giveUp("ses_root");
  assert.equal(a.forms.length, 1); const f = a.forms[0].fields[0];
  assert.match(f.description, /الخدمة[\s\S]*جرّبت 5 مرات[\s\S]*محفوظ/); assert.ok(!/reason=|my-proxy/.test(f.description)); assert.deepEqual(f.options.map((o) => o.value), ["continue", "later"]);
  await a.send("form.replied", { id: a.forms[0].id, sessionID: "ses_root", answer: { q0: "continue" } });
  await a.send("form.replied", { id: a.forms[0].id, sessionID: "ses_root", answer: { q0: "continue" } });
  assert.equal(a.said.length, 1); assert.equal(a.said[0].sessionID, "ses_root");
});

test("no card for a worker's chat, for a failure this guard did not decide, or for someone else's form", async () => {
  const a = await app({ ses_kid: { id: "ses_kid", parentID: "ses_p" }, ses_x: { id: "ses_x" } });
  await a.giveUp("ses_kid"); await a.send("session.execution.failed", { sessionID: "ses_x" });
  await a.send("form.replied", { id: "frm_third-host_1", sessionID: "ses_x", answer: { q0: "continue" } });
  assert.deepEqual([a.forms.length, a.said.length], [0, 0]);
});

test("«سيبها» and a closed card do nothing, and «كمّل» does nothing when the owner already went on", async () => {
  const sessions = { ses_a: { id: "ses_a", time: { busy: 1 } }, ses_b: { id: "ses_b", time: { busy: 1 } }, ses_c: { id: "ses_c", time: { busy: 1 } } }, a = await app(sessions);
  for (const s of Object.keys(sessions)) await a.giveUp(s);
  const id = (s) => a.forms.find((f) => f.sessionID === s).id;
  await a.send("form.replied", { id: id("ses_a"), answer: { q0: "later" } });
  await a.send("form.cancelled", { id: id("ses_b") }); await a.send("form.replied", { id: id("ses_b"), answer: { q0: "continue" } });
  sessions.ses_c.time.busy = Date.now() + 1000; await a.send("form.replied", { id: id("ses_c"), answer: { q0: "continue" } });
  assert.equal(a.said.length, 0);
});
