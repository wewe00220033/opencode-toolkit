// Offline tests for orchestrator_spawn_batch. Run: node --test spawn_batch.test.mjs
// The home directory is redirected before the plugin loads, so no live OpenCode file is read or written.
import "./test-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, mock } from "node:test";

const REAL_HOME = os.homedir();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "orch-batch-test-"));
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
process.env.APPDATA = path.join(TMP, "AppData", "Roaming");
process.env.ORCHESTRATOR_CAP_CACHE_PATH = path.join(TMP, "capabilities-cache.json");
assert.equal(os.homedir(), TMP);
fs.mkdirSync(path.join(TMP, ".config", "opencode"), { recursive: true });
fs.writeFileSync(path.join(TMP, ".config", "opencode", "opencode.json"), JSON.stringify({
  provider: {
    "my-proxy": { name: "My proxy", models: { "acme/main-model": { name: "Main" }, "acme/other-model": { name: "Other" } } },
    "review-host": { name: "Review host", models: { "gateway-x": { name: "X" } } },
  },
}));
const { BATCH_CHILD_SUMMARY_CHARS, BATCH_MAX_RESULT_CHARS, default: plugin } = await import("./index.js");
const { createLeaseGuard } = await import("./lease_guard.mjs");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const MAIN = { providerID: "my-proxy", id: "acme/main-model" };
const WORK = path.join(TMP, "work");
fs.mkdirSync(WORK);
const file = (name) => path.join(WORK, name);
let seq = 0;

// `onPrompt(child)` plays the worker: return its final text, or null to keep running until the timeout.
async function harness({ onPrompt = () => "done", interrupt, directory = WORK } = {}) {
  const tools = new Map();
  const rec = { created: [], prompts: [], interrupts: [], active: 0, maxActive: 0 };
  const children = new Map();
  const parent = `ses_parent_${++seq}`;
  const session = {
    get: async ({ sessionID }) => (sessionID === parent ? { id: parent, agent: "orchestrator", directory } : { id: sessionID }),
    create: async (payload) => {
      const child = { id: `ses_child_${++seq}`, payload, reply: null };
      children.set(child.id, child);
      rec.created.push(payload);
      return { id: child.id };
    },
    prompt: async ({ sessionID, text }) => {
      const child = children.get(sessionID);
      rec.prompts.push(text);
      rec.maxActive = Math.max(rec.maxActive, ++rec.active);
      child.reply = await onPrompt({ ...child, text, index: rec.prompts.length - 1 });
      if (child.reply !== null) rec.active -= 1;
      return {};
    },
    context: async ({ sessionID }) => {
      const child = children.get(sessionID);
      return [{ type: "user", text: "go" }, ...(child?.reply != null ? [{ type: "assistant", finish: "stop", text: child.reply }] : [])];
    },
    interrupt: interrupt === null ? undefined : async (arg) => {
      rec.interrupts.push(arg.sessionID);
      return interrupt ? interrupt(arg) : { interrupted: true };
    },
  };
  const editor = { namespace: () => {}, add: (tool) => tools.set(tool.name, tool) };
  const dispose = await plugin.setup({ location: { directory }, session, tool: { transform: async (fn) => fn(editor) } });
  const tool = tools.get("spawn_batch");
  rec.tool = tool;
  rec.run = async (input) => {
    const res = await tool.execute(input, { sessionID: parent });
    rec.total = res.content.length + JSON.stringify(res.output).length;
    assert.ok(rec.total <= BATCH_MAX_RESULT_CHARS, `returned ${rec.total} chars`);
    return res;
  };
  rec.dispose = () => dispose?.();
  return rec;
}

const task = (over = {}) => ({ agent: "research-writer", prompt: "ابحث", ...over });

// Runs a batch whose workers never finish, without waiting 15 real seconds.
async function runToTimeout(h, input) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    let done = false;
    const pending = h.run({ timeout_ms: 15000, ...input }).finally(() => { done = true; });
    for (let i = 0; i < 400 && !done; i++) {
      for (let k = 0; k < 20; k++) await new Promise((r) => setImmediate(r));
      if (!done) mock.timers.tick(400);
    }
    assert.ok(done, "batch must settle after its timeout");
    return await pending;
  } finally {
    mock.timers.reset();
  }
}

test("the parent gets a short summary and file facts, not the report", async () => {
  const report = "تقرير مفصل\n".repeat(3000);
  const h = await harness({ onPrompt: () => { fs.writeFileSync(file("a.md"), report); return `Found it. ${file("a.md")}`; } });
  const res = await h.run({ tasks: [task({ output_file: "a.md" })] });
  h.dispose();
  assert.equal(res.output.ok, true);
  const [r] = res.output.results;
  assert.deepEqual([r.output_file, r.output_file_exists, r.output_file_bytes], [file("a.md"), true, Buffer.byteLength(report)]);
  assert.match(res.content, /Summary: Found it\./);
  assert.ok(res.content.includes(`File: ${file("a.md")} (${Buffer.byteLength(report)} bytes)`));
  // Contract text: exact path, both possible write tools (gpt models get `patch` only), and a short reply.
  assert.ok(h.prompts[0].includes(`create or change no other file: ${file("a.md")}\n`));
  assert.match(h.prompts[0], /`write`, or `patch` with one `\*\*\* Add File/);
  assert.match(h.prompts[0], /2-5 line summary/);
});

test("tasks without output_file keep working and get no file fields or contract", async () => {
  const h = await harness();
  const res = await h.run({ tasks: [task()] });
  h.dispose();
  assert.equal(res.output.ok, true);
  assert.equal(Object.keys(res.output.results[0]).some((k) => k.startsWith("output_file")), false);
  assert.doesNotMatch(h.prompts[0], /OUTPUT FILE CONTRACT/);
});

test("a worker that finishes without writing, or leaves an old file, is reported as such", async () => {
  fs.writeFileSync(file("old.md"), "from yesterday");
  const h = await harness();
  const res = await h.run({ tasks: [task({ output_file: "missing.md" }), task({ output_file: "old.md" })] });
  h.dispose();
  const [missing, old] = res.output.results;
  assert.deepEqual([missing.output_file_exists, missing.output_file_bytes], [false, 0]);
  assert.match(res.content, /missing\.md \(NOT WRITTEN\)/);
  assert.equal(old.output_file_unchanged, true);
  assert.match(res.content, /old\.md \(14 bytes, OLD FILE/);
});

test("two tasks sharing one output_file are rejected before any session starts", async () => {
  fs.mkdirSync(file("sub"), { recursive: true });
  const same = [
    ["r.md", "r.md"],
    ["r.md", file("r.md")],
    ["r.md", ".\\sub\\..\\r.md"],
    ["new/dir/r.md", "new\\dir\\r.md"],
    ...(process.platform === "win32" ? [["r.md", "R.MD"], ["r.md", "r.md. "]] : []),
  ];
  // The same file through a directory link.
  fs.symlinkSync(file("sub"), file("link"), "junction");
  same.push(["sub/x.md", "link/x.md"]);
  for (const mode of ["wait", "detach"]) {
    for (const [a, b] of same) {
      const h = await harness();
      const res = await h.run({ mode, tasks: [task({ output_file: a }), task(), task({ output_file: b })] });
      h.dispose();
      assert.equal(res.output.ok, false, `${a} vs ${b}`);
      assert.match(res.output.error, /tasks #1 and #3 share the same output_file/);
      assert.equal(h.created.length, 0);
    }
  }
  const ok = await harness();
  assert.equal((await ok.run({ tasks: [task({ output_file: "r.md" }), task({ output_file: "sub/r.md" })] })).output.ok, true);
  ok.dispose();
});

test("unsafe output_file values are rejected before any session starts", async () => {
  fs.mkdirSync(file("folder"), { recursive: true });
  const bad = ["", ".env", "x/.env.local", "opencode.json", "opencode.json.bak", "folder", `${"a".repeat(300)}.md`];
  if (process.platform === "win32") bad.push("a.md:hidden");
  for (const output_file of bad) {
    const h = await harness();
    const res = await h.run({ tasks: [task(), task({ output_file })] });
    h.dispose();
    assert.equal(res.output.ok, false, output_file);
    assert.match(res.output.error, /task #2: output_file/);
    assert.equal(h.created.length, 0);
  }
});

test("content + output stay under the limit for ten workers with huge replies", async () => {
  const huge = "نتيجة \"مهمة\"\n".repeat(4000);
  const h = await harness({ onPrompt: () => huge });
  const deep = "d".repeat(120);
  const res = await h.run({
    max_concurrency: 8,
    tasks: Array.from({ length: 10 }, (_, i) => task({ output_file: `${deep}/report_${i}.md`, title: "t".repeat(500) })),
  });
  h.dispose();
  assert.equal(res.output.results.length, 10);
  for (let i = 1; i <= 10; i++) assert.ok(res.content.includes(`[#${i}]`), `worker ${i} is listed`);
  for (const r of res.output.results) assert.ok(r.child_summary.length > 0 && r.child_summary.length <= BATCH_CHILD_SUMMARY_CHARS);

  const few = await harness({ onPrompt: () => huge });
  const small = await few.run({ tasks: [task(), task(), task()] });
  few.dispose();
  for (const r of small.output.results) assert.ok(r.child_summary.length >= 400 && r.child_summary.length <= BATCH_CHILD_SUMMARY_CHARS);
});

test("the limit also holds when every field is oversized", async () => {
  const h = await harness({ onPrompt: () => { throw new Error("E".repeat(5000)); } });
  const res = await runToTimeout(h, {
    max_concurrency: 8,
    tasks: Array.from({ length: 10 }, (_, i) => task({
      agent: "a".repeat(900), providerID: "p".repeat(900), modelID: "m".repeat(900), variant: "v".repeat(900), output_file: `${"d".repeat(120)}/${i}.md`,
    })),
  });
  h.dispose();
  assert.equal(res.output.results.length, 10);
});

test("max_concurrency allows 8, clamps above it, and still defaults to 2", async () => {
  for (const [asked, want] of [[8, 8], [50, 8], [undefined, 2], [1, 1]]) {
    const h = await harness({ onPrompt: async () => { await new Promise((r) => setTimeout(r, 40)); return "ok"; } });
    const res = await h.run({ ...(asked ? { max_concurrency: asked } : {}), tasks: Array.from({ length: 10 }, () => task()) });
    h.dispose();
    assert.equal(res.output.max_concurrency, want);
    assert.equal(h.maxActive, want);
    assert.equal(res.output.completed, 10);
  }
});

test("a late worker is interrupted once and its written file is still reported", async () => {
  const h = await harness({
    onPrompt: ({ index }) => {
      if (index === 1) return "quick";
      fs.writeFileSync(file("late.md"), "partial findings");
      return null;
    },
  });
  const res = await runToTimeout(h, { tasks: [task({ output_file: "late.md" }), task()] });
  h.dispose();
  const [late, quick] = res.output.results;
  assert.deepEqual([late.status, late.ok, late.interrupted, late.output_file_exists, late.output_file_bytes], ["timed_out", false, true, true, 16]);
  assert.equal(quick.status, "finished");
  assert.deepEqual(h.interrupts, [late.sessionID], "only the late worker is interrupted");
  assert.match(res.content, /timed_out/);
  assert.match(res.content, /late\.md \(16 bytes\)/);
});

test("the file check happens after the interrupt", async () => {
  const h = await harness({ onPrompt: () => null, interrupt: async () => { fs.writeFileSync(file("flush.md"), "12345"); return { interrupted: true }; } });
  const res = await runToTimeout(h, { tasks: [task({ output_file: "flush.md" })] });
  h.dispose();
  assert.equal(res.output.results[0].output_file_bytes, 5);
});

test("a failing, hanging or missing interrupt never throws and is recorded", async () => {
  const cases = [
    [async () => { throw new Error("denied"); }, /denied/],
    [() => { throw new Error("sync boom"); }, /sync boom/],
    [() => new Promise(() => {}), /interrupt_timeout/],
    [null, /interrupt_unavailable/],
  ];
  for (const [interrupt, reason] of cases) {
    const h = await harness({ onPrompt: () => null, interrupt });
    const res = await runToTimeout(h, { tasks: [task()] });
    h.dispose();
    const [r] = res.output.results;
    assert.deepEqual([r.status, r.interrupted], ["timed_out", false]);
    assert.match(r.interrupt_error, reason);
    const trace = JSON.parse(fs.readFileSync(path.join(TMP, ".config", "opencode", "orchestration_trace.json"), "utf8"));
    assert.match(trace.find((e) => e.sessionID === r.sessionID).lastError, reason);
  }
});

test("detach returns the path without claiming anything about the file, and interrupts nobody", async () => {
  const h = await harness();
  const res = await h.run({ mode: "detach", tasks: [task({ output_file: "d.md" })] });
  h.dispose();
  const [r] = res.output.results;
  assert.equal(r.output_file, file("d.md"));
  assert.equal("output_file_exists" in r, false);
  assert.match(res.content, /not checked in detach mode/);
  assert.equal(h.interrupts.length, 0);
});

test("workers run on the default model unless providerID names another provider", async () => {
  const accepted = [
    [{}, MAIN],
    [{ agent: "team-critic" }, MAIN],
    [{ providerID: "my-proxy" }, MAIN],
    [{ modelID: "acme/main-model" }, MAIN],
    [{ modelID: "main-model" }, MAIN],
    [{ modelID: "my-proxy/acme/main-model", variant: "high" }, { ...MAIN, variant: "high" }],
    [{ modelID: "acme/other-model" }, { providerID: "my-proxy", id: "acme/other-model" }],
    [{ providerID: "review-host", modelID: "gateway-x" }, { providerID: "review-host", id: "gateway-x" }],
    [{ providerID: "team-host", modelID: "gateway-x" }, { providerID: "team-host", id: "gateway-x" }], // exists on review-host only: no switch
  ];
  for (const [over, model] of accepted) {
    const h = await harness();
    const res = await h.run({ tasks: [task(over)] });
    h.dispose();
    assert.equal(res.output.ok, true, JSON.stringify(over));
    assert.deepEqual(h.created[0].model, model, JSON.stringify(over));
  }
  for (const over of [{ modelID: "gateway-x" }, { modelID: "review-host/gateway-x" }, { providerID: "review-host" }]) {
    const h = await harness();
    const res = await h.run({ tasks: [task(over)] });
    h.dispose();
    assert.match(res.output.error, /providerID/, JSON.stringify(over));
    assert.equal(h.created.length, 0);
  }
});

test("a failed default-model worker is reported and not moved to another provider", async () => {
  const h = await harness({ onPrompt: () => { throw new Error("HTTP 504"); } });
  const res = await runToTimeout(h, { tasks: [task({ output_file: "f.md" })] });
  h.dispose();
  assert.equal(res.output.ok, false);
  assert.equal(h.created.length, 1);
  assert.equal(res.output.results[0].output_file_exists, false);
});

test("an existing lease by another owner still blocks writers", async () => {
  const guard = createLeaseGuard();
  const lease = guard.acquireLease({ target: WORK, owner: "ses_someone_else" });
  const h = await harness();
  const res = await h.run({ tasks: [task({ output_file: "l.md" })] });
  h.dispose();
  guard.releaseLease({ target: WORK, owner: "ses_someone_else", fencingToken: lease.fencing_token });
  assert.match(res.output.results[0].error, /leased_by:ses_someone_else/);
  assert.equal(h.prompts.length, 0);
});

test("schema advertises output_file and the new limits", async () => {
  const h = await harness();
  h.dispose();
  const props = h.tool.input.properties;
  assert.equal(props.tasks.items.properties.output_file.type, "string");
  assert.deepEqual(props.tasks.items.required, ["agent", "prompt"]);
  assert.match(props.max_concurrency.description, /1\.\.8/);
  assert.notEqual(REAL_HOME, TMP);
});
