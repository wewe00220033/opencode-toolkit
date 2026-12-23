// Offline: small local servers stand in for the vision models.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PYTHON,
  BRIDGE_IMAGE_NOTE,
  STRICT_SYSTEM_PROMPT,
  STRICT_TRANSCRIBE_RULE_AR,
  VisionChainError,
  buildProviderMessages,
  cleanVisionText,
  createVisionChain,
  isInvalidVisionReply,
  isValidPageSpec,
  parseChatResponse,
  preflightFile,
  readPdfHybrid,
  readersFromOptions,
  runPdfHelper,
} from "./vision_core.mjs";
import plugin, { createToolHandlers, createVisionRouter, formatDualImageResult } from "./index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (tag = "a") => Buffer.concat([PNG_SIG, Buffer.from(`fake-png-body-${tag}`)]);
const GOOD = "فاتورة رقم 12345\nالإجمالي: 987.65 جنيه\n[غير مقروء] في السطر الأخير";

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vis-${prefix}-`));
}

/** Fake OpenAI-compatible server; handler(bodyJson, req) -> { status, json } | { status, raw, type } | "hang". */
async function fakeServer(handler) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ body, headers: req.headers });
    const out = await handler(body, req);
    if (out === "hang") return; // never answer (timeout test)
    if (out.raw !== undefined) {
      res.writeHead(out.status || 200, { "content-type": out.type || "text/plain" });
      res.end(out.raw);
      return;
    }
    res.writeHead(out.status || 200, { "content-type": "application/json" });
    res.end(JSON.stringify(out.json ?? {}));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return {
    seen,
    url: `http://127.0.0.1:${srv.address().port}/v1/chat/completions`,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }),
  };
}

const ok = (text, finish = "stop") => ({ json: { choices: [{ message: { role: "assistant", content: text }, finish_reason: finish }] } });
const fail = (status = 500) => ({ status, json: { error: { message: `boom ${status}` } } });
const DEAD_URL = "http://127.0.0.1:9/v1/chat/completions"; // closed port -> connection refused

const VISION_PROVIDERS = [
  { id: "reader-one", name: "Reader one", port: 9001, primary: true, models: ["vision-a"], sendSystemRole: false, bridgeImageNote: true, stream: false, auth: null, minIntervalMs: [0, 0] },
  { id: "reader-two", name: "Reader two", port: 9002, primary: true, models: ["vision-b", "vision-b2"], sendSystemRole: true, bridgeImageNote: false, stream: true, auth: "Bearer example-key", minIntervalMs: [0, 0] },
  { id: "backup", name: "Backup reader", port: 9003, primary: false, models: ["vision-c"], sendSystemRole: false, bridgeImageNote: true, stream: false, auth: null, minIntervalMs: [10000, 15000] },
];

function providers(urls, overrides = {}) {
  return VISION_PROVIDERS.map((p) => ({ ...p, url: urls[p.id] ?? DEAD_URL, timeoutMs: 3000, ...(overrides[p.id] || {}) }));
}

function chainWith(urls, extra = {}) {
  const sleeps = [];
  let clock = 1_000_000;
  const chain = createVisionChain({
    providers: providers(urls, extra.overrides),
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    now: () => clock,
    random: () => 0.5,
    cacheDir: extra.cacheDir ?? null,
    negativeTtlMs: extra.negativeTtlMs ?? 90_000,
  });
  return { chain, sleeps, tick: (ms) => { clock += ms; } };
}

// ------------------------------------------------------------------ chain order + Backup reader without system role
test("fallback Reader one -> Backup reader: neither bridge receives role:system; rules + bridge image note merged into the user text", async () => {
  const first = await fakeServer(() => fail(500));
  const backup = await fakeServer(() => ok(GOOD));
  try {
    const { chain } = chainWith({ "reader-one": first.url, backup: backup.url });
    const r = await chain.analyzeImage({ buffer: png(), filename: "shot.png" });
    assert.equal(r.provider, "backup");
    assert.equal(r.text, GOOD);
    const sBody = first.seen[0].body;
    assert.equal(sBody.model, "vision-a");
    assert.equal(sBody.messages.length, 1, "Reader one: user-only");
    assert.equal(sBody.messages[0].role, "user");
    const sText = sBody.messages[0].content[0].text;
    assert.ok(sText.includes(STRICT_TRANSCRIBE_RULE_AR));
    assert.ok(sText.startsWith(BRIDGE_IMAGE_NOTE), "Reader one is told to open the image link and that [image omitted] is a placeholder");
    assert.ok(!/never say you will download or open/i.test(sText), "the sentence that blocked opening the link is gone");
    assert.match(sBody.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
    const dBody = backup.seen[0].body;
    assert.ok(dBody.messages[0].content[0].text.startsWith(BRIDGE_IMAGE_NOTE));
    assert.equal(dBody.model, "vision-c");
    assert.equal(dBody.stream, false);
    assert.ok(dBody.messages.every((m) => m.role !== "system"), "Backup reader must never get role:system");
    assert.equal(dBody.messages.length, 1);
    assert.ok(dBody.messages[0].content[0].text.includes(STRICT_TRANSCRIBE_RULE_AR));
    assert.match(dBody.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
  } finally {
    await first.close();
    await backup.close();
  }
});

// A real refusal: the model says it cannot see the picture.
const READER_ONE_LIVE_REFUSAL =
  "الصورة غير ظاهرة لدي في الرسالة؛ يظهر مكانها فقط `[image omitted]`. يرجى إرفاق الصورة مباشرة أو إرسال رابطها لأقرأها بدقة.";

test("live refusal is rejected (never cached) and the chain moves on to Backup reader", async () => {
  const dir = tmpDir("refusal");
  const first = await fakeServer(() => ok(READER_ONE_LIVE_REFUSAL));
  const backup = await fakeServer(() => ok(GOOD));
  try {
    const { chain } = chainWith({ "reader-one": first.url, backup: backup.url }, { cacheDir: dir });
    const r = await chain.analyzeImage({ buffer: png("r") });
    assert.equal(r.provider, "backup");
    const cached = fs.readdirSync(dir).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
    assert.equal(cached.length, 1);
    assert.equal(cached[0].provider, "backup", "only the valid Backup reader transcription is cached");
  } finally {
    await Promise.all([first.close(), backup.close()]);
  }
});

test("stale invalid cache entry (e.g. a cached refusal) is ignored and re-read", async () => {
  const dir = tmpDir("stale");
  const first = await fakeServer(() => ok(GOOD));
  try {
    const { chain } = chainWith({ "reader-one": first.url }, { cacheDir: dir });
    await chain.analyzeImage({ buffer: png("stale") });
    const f = path.join(dir, fs.readdirSync(dir)[0]);
    const entry = JSON.parse(fs.readFileSync(f, "utf8"));
    fs.writeFileSync(f, JSON.stringify({ ...entry, text: READER_ONE_LIVE_REFUSAL }));
    const again = chainWith({ "reader-one": first.url }, { cacheDir: dir }).chain;
    const r = await again.analyzeImage({ buffer: png("stale") });
    assert.equal(r.cached, false);
    assert.equal(r.text, GOOD);
    assert.equal(again.stats.httpCalls, 1);
  } finally {
    await first.close();
  }
});

test("invalid replies fall through to Reader two: deepseek-v4-flash first, streamed, with the pool Authorization header", async () => {
  const first = await fakeServer(() => ok("I'll download the image and check it."));
  const backup = await fakeServer(() => ok("Sorry, I can't see the image."));
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "فاتورة رقم 12345\n" } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "[غير مقروء]" }, finish_reason: "stop" }] })}`,
    "data: [DONE]", "",
  ].join("\n");
  const note = await fakeServer(() => ({ raw: sse, type: "text/event-stream" }));
  try {
    const { chain } = chainWith({ "reader-one": first.url, backup: backup.url, "reader-two": note.url });
    const r = await chain.analyzeImage({ buffer: png() });
    assert.equal(r.provider, "reader-two");
    assert.equal(r.model, "vision-b");
    assert.equal(r.text, "فاتورة رقم 12345\n[غير مقروء]");
    assert.equal(note.seen[0].headers.authorization, "Bearer example-key");
    assert.equal(note.seen[0].body.stream, true);
    assert.equal(note.seen[0].body.messages[0].role, "system");
    assert.equal(backup.seen.length, 0, "Backup reader not called when Reader two succeeds before it");
    assert.equal(first.seen[0].body.stream, false);
  } finally {
    await Promise.all([first.close(), backup.close(), note.close()]);
  }
});

test("Reader two deepseek-v4-flash failure moves to vision-b2; finish_reason=length counts as incomplete", async () => {
  const first = await fakeServer(() => ok("partial transcription that was cut", "length"));
  const note = await fakeServer((b) => (b.model === "vision-b" ? fail(502) : ok(GOOD)));
  try {
    const { chain } = chainWith({ "reader-one": first.url, "reader-two": note.url });
    const r = await chain.analyzeImage({ buffer: png() });
    assert.equal(r.model, "vision-b2");
    assert.deepEqual(chain.stats.calls.map((c) => `${c.provider}/${c.model}`), [
      "reader-one/vision-a", "reader-two/vision-b", "reader-two/vision-b2",
    ]);
  } finally {
    await Promise.all([first.close(), note.close()]);
  }
});

test("timeout on Reader one falls back to Backup reader", async () => {
  const first = await fakeServer(() => "hang");
  const backup = await fakeServer(() => ok(GOOD));
  try {
    const { chain } = chainWith({ "reader-one": first.url, backup: backup.url }, { overrides: { "reader-one": { timeoutMs: 150 } } });
    const r = await chain.analyzeImage({ buffer: png() });
    assert.equal(r.provider, "backup");
  } finally {
    await Promise.all([first.close(), backup.close()]);
  }
});

test("all sources fail -> VisionChainError listing every attempt; negative cache blocks hammering, force bypasses", async () => {
  const { chain } = chainWith({});
  await assert.rejects(chain.analyzeImage({ buffer: png() }), (err) => {
    assert.ok(err instanceof VisionChainError);
    assert.deepEqual(err.attempts.map((a) => a.model), ["vision-a", "vision-b", "vision-b2", "vision-c"]);
    return true;
  });
  const calls = chain.stats.httpCalls;
  await assert.rejects(chain.analyzeImage({ buffer: png() }), VisionChainError);
  assert.equal(chain.stats.httpCalls, calls, "negative cache: no new HTTP calls inside the TTL");
  await assert.rejects(chain.analyzeImage({ buffer: png(), force: true }), VisionChainError);
  assert.equal(chain.stats.httpCalls, calls + 4);
});

test("Backup reader pacing: consecutive Backup reader calls wait 10-15 s (injected sleep)", async () => {
  const backup = await fakeServer(() => ok(GOOD));
  try {
    const { chain, sleeps } = chainWith({ backup: backup.url });
    await chain.analyzeImage({ buffer: png("1") });
    assert.deepEqual(sleeps, [], "first Backup reader call is not delayed");
    await chain.analyzeImage({ buffer: png("2") });
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 10_000 && sleeps[0] <= 15_000, `sleep ${sleeps[0]}`);
  } finally {
    await backup.close();
  }
});

// ------------------------------------------------------------------ SHA-256 disk cache
test("SHA-256 disk cache: second chain instance answers from disk with zero HTTP; question changes the key", async () => {
  const dir = tmpDir("cache");
  const first = await fakeServer(() => ok(GOOD));
  try {
    const a = chainWith({ "reader-one": first.url }, { cacheDir: dir }).chain;
    const r1 = await a.analyzeImage({ buffer: png("cache") });
    assert.equal(r1.cached, false);
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 1);
    const b = chainWith({ "reader-one": first.url }, { cacheDir: dir }).chain;
    const r2 = await b.analyzeImage({ buffer: png("cache") });
    assert.equal(r2.cached, true);
    assert.equal(r2.text, GOOD);
    assert.equal(b.stats.httpCalls, 0);
    assert.equal(r2.sha256.length, 64);
    await b.analyzeImage({ buffer: png("cache"), question: "ما رقم الفاتورة؟" });
    assert.equal(b.stats.httpCalls, 1);
    assert.equal(first.seen.length, 2);
  } finally {
    await first.close();
  }
});

test("cache never stores or serves invalid replies", async () => {
  const dir = tmpDir("cache-bad");
  const { chain } = chainWith({}, { cacheDir: dir });
  await assert.rejects(chain.analyzeImage({ buffer: png("x") }));
  assert.equal(fs.readdirSync(dir).length, 0);
});

// ------------------------------------------------------------------ pre-flight
test("pre-flight: missing, empty, directory, text-as-png and wrong kind are rejected before any HTTP", () => {
  const dir = tmpDir("pre");
  const empty = path.join(dir, "empty.png");
  fs.writeFileSync(empty, "");
  const fakePng = path.join(dir, "fake.png");
  fs.writeFileSync(fakePng, "not really an image");
  const real = path.join(dir, "real.png");
  fs.writeFileSync(real, png());
  const pdf = path.join(dir, "doc.pdf");
  fs.writeFileSync(pdf, "%PDF-1.7\n%fake\n");
  assert.equal(preflightFile(path.join(dir, "nope.png")).error, "file_not_found");
  assert.equal(preflightFile(empty).error, "empty_file");
  assert.equal(preflightFile(dir).error, "not_a_file");
  assert.equal(preflightFile(fakePng).error, "unsupported_type");
  assert.equal(preflightFile("").error, "path_required");
  assert.deepEqual(
    (({ ok: o, mime, kind }) => ({ ok: o, mime, kind }))(preflightFile(real, { kinds: ["image"] })),
    { ok: true, mime: "image/png", kind: "image" },
  );
  assert.equal(preflightFile(pdf, { kinds: ["image"] }).error, "unsupported_type");
  assert.equal(preflightFile(pdf, { kinds: ["pdf"] }).kind, "pdf");
  assert.equal(preflightFile("real.png", { baseDir: dir }).ok, true, "relative path resolves against the workspace");
});

test("anti-hallucination filter", () => {
  assert.ok(isInvalidVisionReply(""));
  assert.ok(isInvalidVisionReply("Let me open the image first."));
  assert.ok(isInvalidVisionReply("I cannot see any image in your message."));
  assert.ok(isInvalidVisionReply("لا أستطيع رؤية الصورة المرفقة."));
  assert.ok(isInvalidVisionReply("لم يتم إرفاق أي صورة."));
  // the live refusal and its pieces
  assert.ok(isInvalidVisionReply(READER_ONE_LIVE_REFUSAL));
  assert.ok(isInvalidVisionReply("الصورة غير ظاهرة عندي."));
  assert.ok(isInvalidVisionReply("المرفق غير ظاهر"));
  assert.ok(isInvalidVisionReply("الملف غير ظاهر"));
  assert.ok(isInvalidVisionReply("اللقطة غير ظاهرة"));
  assert.ok(!isInvalidVisionReply("رقم الصفحة غير ظاهر"));
  const coverReply =
    "**النص العربي الظاهر في الصورة، حرفياً وبترتيب الأسطر:**\n\n" +
    "أعلام السنة المنشورة\nاعتقاد الطائفة الناجية المنصورة\nتأليف الشيخ حافظ بن أحمد الحكمي\n" +
    "المتوفى (1377 هـ)\nتحقيق اسم تجريبي\n\nرقم الصفحة غير ظاهر في الصورة.";
  assert.ok(!isInvalidVisionReply(coverReply), "live cover reply with 'رقم الصفحة غير ظاهر' must be accepted");
  assert.ok(isInvalidVisionReply("يرجى إرفاق الصورة مرة أخرى."));
  assert.ok(isInvalidVisionReply("لا تظهر لي أي صورة في الرسالة."));
  assert.ok(isInvalidVisionReply("The image is not visible in your message. Please upload it again."));
  assert.ok(isInvalidVisionReply("I don't see an image here."));
  const longWithPlaceholder = `${"سطر منقول من الصفحة. ".repeat(40)}\n[image omitted]`;
  assert.ok(isInvalidVisionReply(longWithPlaceholder), "[image omitted] in a reply is always a non-reading, whatever the length");
  assert.ok(isInvalidVisionReply("اقرأ الصورة المرفقة photo_2026-12-21.jpg وانقل كل"), "an echo of the prompt must be rejected");
  assert.ok(!/\btitle\b/i.test(STRICT_SYSTEM_PROMPT), "system prompt must not contain 'title'");
  const noteMsgs = buildProviderMessages(VISION_PROVIDERS.find((p) => p.id === "reader-two"), "read image", "data:image/png;base64,AA==");
  assert.equal(noteMsgs[0].role, "system");
  assert.match(noteMsgs[0].content, /list_skills/);
  for (const id of ["reader-one", "backup"]) {
    const uMsgs = buildProviderMessages(VISION_PROVIDERS.find((p) => p.id === id), "read image", "data:image/png;base64,AA==");
    assert.equal(uMsgs.length, 1);
    assert.equal(uMsgs[0].role, "user");
  }
  assert.ok(!isInvalidVisionReply(GOOD));
  assert.ok(!isInvalidVisionReply("[غير مقروء]"), "an honest unreadable marker is a valid reply");
  const longPage = `${"سطر منقول من الصفحة. ".repeat(30)}\nI can't see the image — نص مكتوب في الصفحة نفسها`;
  assert.ok(!isInvalidVisionReply(longPage), "long transcriptions that quote such a phrase stay valid");
});

test("SSE response parsing", async () => {
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "سطر " } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "أول" }, finish_reason: "stop" }] })}`,
    "data: [DONE]", "",
  ].join("\n");
  const r = await parseChatResponse(new Response(sse, { headers: { "content-type": "text/event-stream" } }));
  assert.deepEqual(r, { text: "سطر أول", finishReason: "stop" });
  const j = await parseChatResponse(new Response(JSON.stringify({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] })));
  assert.equal(j.text, "ab");
});

// ------------------------------------------------------------------ providers hooked
test("options.readers: bad entries are dropped, the key comes from the environment, backups are marked", () => {
  const r = readersFromOptions([
    { id: "One", url: "https://a.example/v1/chat/completions", model: "m1", apiKeyEnv: "K1" },
    { url: "http://127.0.0.1:9/v1/chat/completions", models: ["m2", "m3"], backup: true, systemRole: false },
    { id: "no-url", models: ["x"] }, { id: "no-model", url: "https://b.example" }, null,
  ], { K1: "example-key" });
  assert.deepEqual(r.map((x) => [x.id, x.primary, x.models, x.auth, x.sendSystemRole]), [
    ["one", true, ["m1"], "Bearer example-key", true], ["reader-2", false, ["m2", "m3"], null, false]]);
  assert.deepEqual(readersFromOptions(undefined), []);
});

test("the add-on: silent without readers; with readers it hooks only the named providers and reads the picture for them", async () => {
  const dir = tmpDir("setup");
  process.env.IMAGE_READER_LOG = path.join(dir, "log"); process.env.IMAGE_READER_CACHE = path.join(dir, "cache");
  const srv = await fakeServer(() => ok(GOOD));
  try {
    const run = async (options) => {
      const hooks = [], tools = [];
      await plugin.setup({ options, session: { hook: async (name, fn, o) => hooks.push([name, o.providerID, fn]) },
        tool: { transform: async (f) => f({ namespace() {}, add: (d) => tools.push(d.name) }) } });
      return { hooks, tools };
    };
    assert.deepEqual(await run({}), { hooks: [], tools: [] });
    const { hooks, tools } = await run({ providers: ["text-host"], readers: [{ id: "one", url: srv.url, model: "m1" }] });
    assert.deepEqual(hooks.map((h) => h.slice(0, 2)), [["context", "text-host"], ["compaction", "text-host"]]);
    assert.deepEqual(tools, ["inspect", "ocr_read"]);
    const ev = { messages: [{ role: "user", content: [{ type: "media", filename: "a.png", media: { mediaType: "image/png", source: { type: "base64", data: png().toString("base64") } } }] }] };
    await hooks[0][2](ev);
    assert.equal(ev.messages[0].content[0].type, "text");
    assert.match(ev.messages[0].content[0].text, /987\.65/);
  } finally {
    await srv.close();
  }
});

// ------------------------------------------------------------------ PDF
test("page spec validation", () => {
  for (const s of ["", "all", "1-5", "120-122", "3,7-9", "3, 7-9"]) assert.ok(isValidPageSpec(s), s);
  for (const s of ["5-", "a", "1..3", "-2", "1;2"]) assert.ok(!isValidPageSpec(s), s);
});

test("readPdfHybrid: digital pages use zero vision calls, scanned pages go through the chain, doc cache skips the helper", async () => {
  const dir = tmpDir("hy");
  const img = path.join(dir, "p2.webp");
  fs.writeFileSync(img, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.from("x")]));
  const pdf = path.join(dir, "doc.pdf");
  fs.writeFileSync(pdf, "%PDF-1.7\n");
  let helperCalls = 0;
  const helper = async ({ pages }) => {
    helperCalls += 1;
    assert.equal(pages, "1-2");
    return {
      ok: true, pdf, total_pages: 12, dpi: 170, truncated: false, next_range: null,
      digital_pages: [1], image_pages: [2],
      pages: [{ page: 1, mode: "digital", text: "نص رقمي حقيقي" }, { page: 2, mode: "image", image_path: img }],
    };
  };
  const analyzed = [];
  const chain = { analyzeImage: async ({ buffer, filename }) => { analyzed.push(filename); return { text: GOOD, provider: "reader-one", model: "vision-a", cached: false }; } };
  const docCacheDir = path.join(dir, "docs");
  const r = await readPdfHybrid({ pdfPath: pdf, pages: "1-2", chain, helper, docCacheDir });
  assert.equal(r.vision_calls, 1);
  assert.deepEqual(analyzed, ["doc.pdf — صفحة 2"]);
  assert.equal(r.pages[0].source, "text-layer");
  assert.match(r.combinedText, /--- صفحة 1 \(نص رقمي\) ---\nنص رقمي حقيقي/);
  assert.match(r.combinedText, /--- صفحة 2 \(رؤية: reader-one\/vision-a\) ---/);
  const again = await readPdfHybrid({ pdfPath: pdf, pages: "1-2", chain, helper, docCacheDir });
  assert.equal(again.cached, true);
  assert.equal(helperCalls, 1, "document cache hit must not spawn the helper again");
});

const havePython = spawnSync(DEFAULT_PYTHON, ["-I", "-c", "import pypdfium2, pypdf, PIL"], { windowsHide: true }).status === 0;

function makePdfs(dir) {
  const script = `
import sys
from PIL import Image, ImageDraw
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
out = sys.argv[1]
imgs = [Image.new("RGB", (620, 877), "white") for _ in range(12)]
for i, im in enumerate(imgs):
    ImageDraw.Draw(im).rectangle([40, 40 + i, 400, 120 + i], outline="black", width=3)
imgs[0].save(out + "/scan.pdf", "PDF", save_all=True, append_images=imgs[1:], resolution=72.0)
w = PdfWriter()
font = w._add_object(DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")}))
page = w.add_blank_page(612, 792)
page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
s = DecodedStreamObject(); s.set_data(b"BT /F1 9 Tf 40 720 Td (Digital invoice 12345 total 987.65 EGP due 2026-12-21 alpha) Tj ET")
page[NameObject("/Contents")] = w._add_object(s)
with open(out + "/digital.pdf", "wb") as fh:
    w.write(fh)
`;
  const r = spawnSync(DEFAULT_PYTHON, ["-I", "-B", "-c", script, dir], { windowsHide: true, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

test("integration: real pdf_ocr_helper.py (pypdfium2) + fake vision server", { skip: !havePython && "python/pypdfium2 missing" }, async () => {
  const dir = tmpDir("int");
  makePdfs(dir);
  const first = await fakeServer(() => ok(GOOD));
  try {
    const { chain } = chainWith({ "reader-one": first.url }, { cacheDir: path.join(dir, "v2") });
    const pageOutDir = path.join(dir, "pages");
    const dig = await readPdfHybrid({ pdfPath: path.join(dir, "digital.pdf"), chain, pageOutDir, helper: runPdfHelper });
    assert.deepEqual(dig.digital_pages, [1]);
    assert.equal(dig.vision_calls, 0);
    assert.match(dig.combinedText, /Digital invoice 12345/);
    assert.equal(first.seen.length, 0, "digital PDF must not touch the vision chain");

    const scan = await readPdfHybrid({ pdfPath: path.join(dir, "scan.pdf"), chain, pageOutDir, helper: runPdfHelper });
    assert.equal(scan.total_pages, 12);
    assert.deepEqual(scan.image_pages, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(scan.truncated, true);
    assert.equal(scan.next_range, "11-12");
    assert.equal(scan.vision_calls, 10);
    assert.match(first.seen[0].body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);

    const tail = await readPdfHybrid({ pdfPath: path.join(dir, "scan.pdf"), pages: "11-12", chain, pageOutDir, helper: runPdfHelper });
    assert.deepEqual(tail.image_pages, [11, 12]);
    assert.equal(tail.truncated, false);

    await assert.rejects(runPdfHelper({ pdfPath: path.join(dir, "missing.pdf") }), (e) => e.code === "file_not_found");
  } finally {
    await first.close();
  }
});

// ------------------------------------------------------------------ plugin surface (index.js)
test("transformContext: tool-result image and PDF become text; user media still handled; untouched otherwise", async () => {
  const chain = { analyzeImage: async ({ filename }) => ({ text: `${GOOD} (${filename})`, provider: "reader-one", providerName: "Reader one", model: "vision-a", cached: false }) };
  const pdfReads = [];
  const readPdf = async (buffer, label) => {
    pdfReads.push(label);
    return { digital_pages: [1], image_pages: [], failed_pages: 0, truncated: true, total_pages: 40, next_range: "11-20", combinedText: "--- صفحة 1 (نص رقمي) ---\nx" };
  };
  const router = createVisionRouter({ chain, readPdf });
  const b64 = png().toString("base64");
  const pdfB64 = Buffer.from("%PDF-1.7\n%x\n").toString("base64");
  const textMsg = { role: "assistant", content: [{ type: "text", text: "hi" }] };
  const ev = {
    messages: [
      { role: "user", content: [{ type: "text", text: "شوف الصورة" }, { type: "media", filename: "shot.png", media: { mediaType: "image/png", source: { type: "base64", data: b64 } } }] },
      textMsg,
      { role: "tool", content: [{ type: "tool-result", result: { type: "content", value: [
        { type: "text", text: "Image read successfully" },
        { type: "file", uri: `data:image/png;base64,${b64}`, mime: "image/png", name: "a.png" },
        { type: "file", uri: `data:application/pdf;base64,${pdfB64}`, mime: "application/pdf", name: "book.pdf" },
      ] } }] },
    ],
  };
  await router.transformContext(ev);
  assert.match(ev.messages[0].content[1].text, /عبر Reader one \(vision-a\) — shot\.png/);
  assert.equal(ev.messages[1], textMsg, "messages without media keep their identity");
  const vals = ev.messages[2].content[0].result.value;
  assert.equal(vals[0].text, "Image read successfully");
  assert.match(vals[1].text, /🖼️ .*a\.png/);
  assert.match(vals[2].text, /📄 \[قراءة PDF هجينة تلقائية — book\.pdf/);
  assert.match(vals[2].text, /pages="11-20"/);
  assert.deepEqual(pdfReads, ["book.pdf"]);
  assert.ok(!JSON.stringify(ev.messages).includes("base64,"), "no raw base64 is left for the text-only model");
});

test("transformContext: chain failure is reported honestly instead of guessing", async () => {
  const chain = { analyzeImage: async () => { throw new VisionChainError([{ provider: "reader-one", model: "m", error: "down" }]); } };
  const router = createVisionRouter({ chain, readPdf: async () => { throw new Error("unused"); } });
  const ev = { messages: [{ role: "tool", content: [{ type: "tool-result", result: { type: "content", value: [
    { type: "file", uri: `data:image/png;base64,${png().toString("base64")}`, mime: "image/png", name: "a.png" },
  ] } }] }] };
  await router.transformContext(ev);
  assert.match(ev.messages[0].content[0].result.value[0].text, /⚠️ \[تعذّر تحليل المرفق \(a\.png\).*لا تخمّن/);
});

test("tools: vision_inspect pre-flight + chain; pdf_ocr_read validates pages and forwards them", async () => {
  const dir = tmpDir("tools");
  const img = path.join(dir, "shot.png");
  fs.writeFileSync(img, png("tool"));
  const pdf = path.join(dir, "book.pdf");
  fs.writeFileSync(pdf, "%PDF-1.7\n");
  const asked = [];
  const chain = { analyzeImage: async (a) => { asked.push(a); return { text: GOOD, provider: "backup", providerName: "Backup reader", model: "vision-c", cached: false, sha256: "f".repeat(64) }; } };
  const seenPdf = [];
  const pdfReader = async (args) => { seenPdf.push(args); return { ok: true, digital_pages: [120], image_pages: [121, 122], failed_pages: 0, truncated: false, total_pages: 300, next_range: null, pages: [], combinedText: "..." }; };
  const t = createToolHandlers({ chain, pdfReader, baseDir: () => dir });

  const miss = await t.visionInspect({ path: path.join(dir, "nope.png") });
  assert.equal(miss.output.error, "file_not_found");
  assert.equal(asked.length, 0);
  const notImg = await t.visionInspect({ path: pdf });
  assert.equal(notImg.output.error, "unsupported_type");

  const r = await t.visionInspect({ path: "shot.png", question: "ما الرقم؟" });
  assert.equal(r.output.ok, true);
  assert.equal(r.output.provider, "backup");
  assert.equal(asked[0].question, "ما الرقم؟");
  assert.equal(asked[0].force, true);

  const bad = await t.pdfOcrRead({ path: pdf, pages: "5-" });
  assert.equal(bad.output.error, "bad_page_range");
  const p = await t.pdfOcrRead({ path: pdf, pages: "120-122", dpi: 400 });
  assert.equal(p.output.ok, true);
  assert.equal(seenPdf[0].pages, "120-122");
  assert.equal(seenPdf[0].dpi, 200, "dpi clamped to 150-200");
  assert.match(p.content, /1 صفحة نص رقمي، 2 صفحة عبر الرؤية/);
});

test("runPdfHelper path points at the helper next to this module", () => {
  assert.ok(fs.existsSync(path.join(HERE, "pdf_ocr_helper.py")));
});

// ------------------------------------------------------------------ v2.1 dual-parallel 
test("cleanVisionText strips Reader one UI wrapper tags while preserving Arabic text verbatim", () => {
  const raw = `<badge color="success">تم</badge>\n<box border radius="lg" padding={3}>\n  <title size="xl" tabularNums={true}>١٢١</title>\n  <row align="center"><text color="#9B4058">اسم تجريبي</text></row>\n</box>`;
  const cleaned = cleanVisionText(raw);
  assert.ok(!/<\/?(?:box|title|badge|row|text)\b/i.test(cleaned));
  assert.ok(cleaned.includes("١٢١"));
  assert.ok(cleaned.includes("اسم تجريبي"));
  assert.ok(cleaned.includes("تم"));
});

test("analyzeImageDual: Reader one and Reader two run in parallel, both readings returned, Backup reader not called", async () => {
  const events = [];
  const first = await fakeServer(async () => {
    events.push("reader-one:start");
    await new Promise((r) => setTimeout(r, 40));
    events.push("reader-one:end");
    return ok(`<title size="2xl">١٢١</title>\nقراءة أولى: ${GOOD}`);
  });
  const note = await fakeServer(async () => {
    events.push("note:start");
    await new Promise((r) => setTimeout(r, 40));
    events.push("note:end");
    return ok(`قراءة تانية: ${GOOD}`);
  });
  const backup = await fakeServer(() => ok("BACKUP SHOULD NOT BE CALLED"));
  try {
    const { chain } = chainWith({ "reader-one": first.url, "reader-two": note.url, backup: backup.url });
    const d = await chain.analyzeImageDual({ buffer: png("dual1"), filename: "p121.jpg" });
    assert.equal(d.mode, "dual");
    assert.equal(d.readings.length, 2);
    assert.equal(d.failures.length, 0);
    assert.equal(backup.seen.length, 0, "Backup reader must not be called when both primaries succeed");
    assert.deepEqual(d.readings.map((r) => r.provider), ["reader-one", "reader-two"]);
    assert.ok(!d.readings[0].text.includes("<title"), "Reader one UI tags stripped");
    assert.ok(d.readings[0].text.includes("١٢١"));
    const firstTwo = new Set(events.slice(0, 2));
    assert.deepEqual(firstTwo, new Set(["reader-one:start", "note:start"]), "both primaries started in parallel");
    const formatted = formatDualImageResult("p121.jpg", d);
    assert.match(formatted, /قراءة بصرية مزدوجة أونلاين بالتوازي/);
    assert.match(formatted, /قارن بين الردين بدقة/);
    assert.match(formatted, /Reader one \(:9001 \/ vision-a\)/);
    assert.match(formatted, /Reader two \(:9002 \/ vision-b\)/);
  } finally {
    await Promise.all([first.close(), note.close(), backup.close()]);
  }
});

test("analyzeImageDual: when one primary fails, Backup reader fallback runs to try to supply a second reading", async () => {
  const first = await fakeServer(() => fail(503));
  const note = await fakeServer(() => ok(`تانية: ${GOOD}`));
  const backup = await fakeServer(() => ok(`احتياطي: ${GOOD}`));
  try {
    const { chain } = chainWith({ "reader-one": first.url, "reader-two": note.url, backup: backup.url });
    const d = await chain.analyzeImageDual({ buffer: png("dual2"), filename: "p121.jpg" });
    assert.equal(d.readings.length, 2);
    assert.deepEqual(d.readings.map((r) => r.provider), ["reader-two", "backup"]);
    assert.ok(d.failures.some((f) => f.provider === "reader-one"));
    const formatted = formatDualImageResult("p121.jpg", d);
    assert.match(formatted, /مزودات تعذّرت/);
    assert.match(formatted, /reader-one\/vision-a/);
  } finally {
    await Promise.all([first.close(), note.close(), backup.close()]);
  }
});

test("analyzeImageDual: when Reader two and Backup reader (418) fail, returns Reader one alone with honest failure list", async () => {
  const first = await fakeServer(() => ok(`أولى: ${GOOD}`));
  const note = await fakeServer(() => fail(504));
  const backup = await fakeServer(() => fail(418));
  try {
    const { chain } = chainWith({ "reader-one": first.url, "reader-two": note.url, backup: backup.url });
    const d = await chain.analyzeImageDual({ buffer: png("dual3"), filename: "p121.jpg" });
    assert.equal(d.readings.length, 1);
    assert.equal(d.readings[0].provider, "reader-one");
    assert.ok(d.failures.some((f) => f.provider === "reader-two"));
    assert.ok(d.failures.some((f) => f.provider === "backup"));
    const formatted = formatDualImageResult("p121.jpg", d);
    assert.match(formatted, /نجح مزود واحد فقط وتعذّر التحقق المزدوج/);
    assert.match(formatted, /backup\/vision-c: HTTP 418/);
  } finally {
    await Promise.all([first.close(), note.close(), backup.close()]);
  }
});

test("analyzeImageDual: per-provider disk cache reuses succeeded primary without re-calling it", async () => {
  const dir = tmpDir("dual-cache");
  let noteCalls = 0;
  const first = await fakeServer(() => ok(`أولى: ${GOOD}`));
  const note = await fakeServer(() => {
    noteCalls += 1;
    return noteCalls <= 2 ? fail(502) : ok(`تانية: ${GOOD}`);
  });
  try {
    const a = chainWith({ "reader-one": first.url, "reader-two": note.url }, { cacheDir: dir }).chain;
    const d1 = await a.analyzeImageDual({ buffer: png("dcache") });
    assert.equal(d1.readings.length, 1);
    assert.equal(d1.readings[0].provider, "reader-one");
    assert.equal(first.seen.length, 1);

    const b = chainWith({ "reader-one": first.url, "reader-two": note.url }, { cacheDir: dir }).chain;
    const d2 = await b.analyzeImageDual({ buffer: png("dcache") });
    assert.equal(d2.readings.length, 2);
    assert.equal(first.seen.length, 1, "Reader one served from per-provider cache (no extra HTTP)");
    assert.equal(d2.readings.find((r) => r.provider === "reader-one").cached, true);
    assert.equal(d2.readings.find((r) => r.provider === "reader-two").cached, false);
  } finally {
    await Promise.all([first.close(), note.close()]);
  }
});

test("vision_inspect supports provider param (dual default, single override, rejects unknown)", async () => {
  const dir = tmpDir("dual-tool");
  const img = path.join(dir, "shot.png");
  fs.writeFileSync(img, png("dualtool"));
  const calls = [];
  const chain = {
    analyzeImageDual: async (a) => {
      calls.push(a);
      if (a.targetProvider === "reader-two") {
        return {
          mode: "single", sha256: "a".repeat(64), cached: false, failures: [],
          readings: [{ provider: "reader-two", providerName: "Reader two", port: 9002, model: "vision-b", text: "تانية", cached: false }],
        };
      }
      return {
        mode: "dual", sha256: "a".repeat(64), cached: false, failures: [],
        readings: [
          { provider: "reader-one", providerName: "Reader one", port: 9001, model: "vision-a", text: "أولى", cached: false },
          { provider: "reader-two", providerName: "Reader two", port: 9002, model: "vision-b", text: "تانية", cached: false },
        ],
      };
    },
  };
  const t = createToolHandlers({ chain, readerIds: ["reader-one", "reader-two", "backup"], baseDir: () => dir });
  const bad = await t.visionInspect({ path: "shot.png", provider: "tesseract" });
  assert.equal(bad.output.error, "bad_provider");
  const both = await t.visionInspect({ path: "shot.png" });
  assert.equal(both.output.ok, true);
  assert.equal(both.output.count, 2);
  assert.equal(calls[0].targetProvider, "dual");
  assert.match(both.content, /قراءة بصرية مزدوجة أونلاين بالتوازي/);
  const one = await t.visionInspect({ path: "shot.png", provider: "reader-two" });
  assert.equal(one.output.mode, "single");
  assert.equal(one.output.count, 1);
  assert.equal(calls[1].targetProvider, "reader-two");
});
