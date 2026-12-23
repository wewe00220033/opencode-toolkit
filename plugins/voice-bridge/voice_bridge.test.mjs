// Offline: a small local server stands in for the transcription service. The real worker program runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PENDING_TAG, createBridge, loadConfig } from "./index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

async function setup(answer, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-")), seen = [];
  const srv = http.createServer(async (q, r) => {
    const parts = []; for await (const c of q) parts.push(c);
    seen.push({ auth: q.headers.authorization, body: Buffer.concat(parts).toString("latin1") });
    const [status, json, wait = 0] = answer(seen.length);
    setTimeout(() => { r.writeHead(status, { "Content-Type": "application/json" }); r.end(JSON.stringify(json)); }, wait);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  process.env.VOICE_TEST_KEY = "example-key";
  const config = loadConfig({ state_dir: path.join(dir, "data"), model: "m1", api_url: `http://127.0.0.1:${srv.address().port}/v1/audio/transcriptions`, api_key_env: "VOICE_TEST_KEY",
    worker_cmd: [process.execPath, path.join(HERE, "example_worker.mjs")], ...extra });
  const bridge = createBridge({ config, state: {}, noClipboard: true, log: () => {} });
  const file = path.join(dir, "note.m4a"); fs.writeFileSync(file, "fake audio");
  const ask = (id, text = `\nAttached file: \`${file}\``) => ({ messageID: id, sessionID: "s1", prompt: { text: `please do this${text}` }, metadata: {} });
  return { bridge, seen, ask, dir, close: () => { srv.closeAllConnections(); srv.close(); } };
}

test("an attached voice note becomes text, and the same note is not sent twice", async () => {
  const t = await setup(() => [200, { text: "move the meeting to Tuesday" }]);
  try {
    const ev = t.ask("m1"); await t.bridge.onPrompt({}, ev);
    assert.match(ev.prompt.text, /^please do this/); assert.match(ev.prompt.text, /move the meeting to Tuesday/); assert.ok(!ev.prompt.text.includes("Attached file"));
    assert.equal(t.seen[0].auth, "Bearer example-key"); assert.match(t.seen[0].body, /name="model"\r\n\r\nm1/); assert.match(t.seen[0].body, /fake audio/);
    const again = t.ask("m2"); await t.bridge.onPrompt({}, again);
    assert.match(again.prompt.text, /move the meeting to Tuesday/); assert.equal(t.seen.length, 1);
  } finally { t.close(); }
});

test("a long voice: the chat goes on at once, and the model still gets the words", async () => {
  const t = await setup(() => [200, { text: "a very long story" }, 900], { fast_wait_ms: 50 });
  try {
    const ev = t.ask("m1"); await t.bridge.onPrompt({}, ev);
    assert.ok(ev.prompt.text.startsWith(PENDING_TAG)); assert.ok(!ev.prompt.text.includes("a very long story"));
    const ctx = { sessionID: "s1", messages: [{ id: "m1", role: "user", content: [{ type: "text", text: ev.prompt.text }] }] };
    await t.bridge.onContext({}, ctx);
    assert.match(ctx.messages[0].content[0].text, /a very long story/); assert.ok(!ctx.messages[0].content[0].text.includes(PENDING_TAG));
  } finally { t.close(); }
});

test("when it fails you are told why, and nothing is guessed", async () => {
  const t = await setup(() => [500, { error: "down" }]);
  try {
    await assert.rejects(t.bridge.onPrompt({}, t.ask("m1")), (e) => e.code === "SERVICE_ERROR" && /HTTP 500/.test(e.message));
    assert.match(fs.readFileSync(path.join(t.dir, "data", "last_error.md"), "utf8"), /SERVICE_ERROR/);
  } finally { t.close(); }
});

test("a message without a voice note is left alone, and a missing service address is said clearly", async () => {
  const t = await setup(() => [200, { text: "x" }], { api_url: "" });
  try {
    const ev = t.ask("m1", ""); await t.bridge.onPrompt({}, ev);
    assert.equal(ev.prompt.text, "please do this"); assert.equal(t.seen.length, 0);
    await assert.rejects(t.bridge.onPrompt({}, t.ask("m2")), /api_url/);
  } finally { t.close(); }
});
