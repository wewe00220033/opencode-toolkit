import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { makePatch, scan, compare, isSecret, LIMITS } from "../core.mjs"; import { recorder, targets, hasGit, judge, wentOn } from "../index.js";

// يطبّق الـ patch على النص القديم: لازم يطلع النص الجديد بالظبط
function apply(before, patch) {
  const src = before === "" ? [] : before.split("\n"), noEnd = before !== "" && src.at(-1) !== ""; if (!noEnd) src.pop();
  const out = []; let at = 0, tail = !noEnd, lines = patch ? patch.split("\n") : [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], h = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(l);
    if (h) { const to = +h[2] ? +h[1] - 1 : +h[1]; while (at < to) out.push(src[at++]); continue; }
    if (l.startsWith("\\")) continue;
    if (l[0] === "+") out.push(l.slice(1)); else { assert.equal(l.slice(1), src[at]); if (l[0] === " ") out.push(src[at]); at++; }
    if (l[0] !== "-") tail = !(lines[i + 1] || "").startsWith("\\");
  }
  const reached = at; while (at < src.length) out.push(src[at++]);
  if (reached < src.length) tail = !noEnd;
  return out.length ? out.join("\n") + (tail ? "\n" : "") : "";
}
test("the patch turns the old text into the new one (3000 random pairs)", () => {
  let seed = 7; const r = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const text = () => { const n = r(14); return Array.from({ length: n }, () => "abcde"[r(5)]).join("\n") + (n && r(2) ? "\n" : ""); };
  for (let i = 0; i < 3000; i++) { const a = text(), b = text(), p = makePatch(a, b); assert.equal(apply(a, p.patch), b, JSON.stringify([a, b, p.patch])); assert.equal(p.patch === "", a === b); }
});
test("counts are minimal and a huge rewrite still finishes", () => {
  assert.deepEqual((({ additions, deletions }) => [additions, deletions])(makePatch("a\nb\nc\n", "a\nB\nc\nd\n")), [2, 1]);
  const a = Array.from({ length: 9000 }, (_, i) => "x" + i).join("\n"), b = Array.from({ length: 9000 }, (_, i) => "y" + i).join("\n"), t = Date.now();
  assert.equal(makePatch(a, b).additions, 9000); assert.ok(Date.now() - t < 5000);
});
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "turn-review-"));
const memory = () => { const m = new Map(); return { get: async (k) => m.get(k), set: async (k, v) => void m.set(k, JSON.parse(JSON.stringify(v))) }; };
test("secrets, binary and large files are listed without their content", async () => {
  for (const n of [".env", ".env.local", "accounts_x.json", "keys.txt", "my_token.json", "id_rsa", "a.pem"]) assert.ok(isSecret(n), n);
  for (const n of ["keyboard.js", "monkeys.txt.md", "index.html", "tokenizer.py"]) assert.ok(!isSecret(n), n);
  const d = temp(); fs.writeFileSync(d + "/.env", "K=1"); fs.writeFileSync(d + "/a.bin", Buffer.from([1, 0, 2])); fs.writeFileSync(d + "/b.txt", "x".repeat(LIMITS.fileBytes + 1));
  const s = await scan(d); assert.deepEqual([...s.values()].map((x) => [x.note, x.text]).sort(), [["binary", undefined], ["large", undefined], ["secret", undefined]]);
  assert.equal(compare(".env", { size: 3, mtime: 1, note: "secret" }, { size: 4, mtime: 2, note: "secret" }).patch, ""); fs.rmSync(d, { recursive: true });
});
const names = (list) => (list || []).map((f) => [path.basename(f.file), f.status]);
/** أداة كاملة: قبلها، شغلها، وبعدها. */
let calls = 0;
async function use(rec, sid, tool, input, work = () => {}, stays = false) { const id = "c" + ++calls; await rec.before(sid, "m-" + sid, id, tool, input); await work(); await rec.after(sid, id, stays); return id; }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true }));

test("a turn without Git: edit, new file, delete and a shell change", async () => {
  const d = temp(); fs.writeFileSync(d + "/a.txt", "1\n2\n"); fs.writeFileSync(d + "/gone.txt", "bye\n"); fs.writeFileSync(d + "/same.txt", "x\n");
  const rec = recorder(d, memory(), LIMITS, []); await rec.ready("s");
  await use(rec, "s", "edit", { path: "a.txt" }, () => fs.writeFileSync(d + "/a.txt", "1\ntwo\n3\n"));
  await use(rec, "s", "shell", { command: "x" }, () => { fs.rmSync(d + "/gone.txt"); fs.mkdirSync(d + "/sub"); fs.writeFileSync(d + "/sub/new.txt", "n\n"); });
  rec.step("s", "m3"); assert.equal((await rec.get("s", "m3")).pending, true); rec.finish("s");
  const got = await rec.get("s", "m3");
  assert.deepEqual(got.files.map((f) => [f.file, f.status, f.additions, f.deletions]), [["a.txt", "modified", 2, 1], ["gone.txt", "deleted", 0, 1], ["sub/new.txt", "added", 1, 0]]);
  assert.deepEqual(got.outside, []);
  await rec.ready("s", "m4"); rec.finish("s"); assert.deepEqual((await rec.get("s", "m4")).files, []);           // رد من غير تعديل
  clean(d);
});
test("a reply that did nothing never gets files another program wrote (the owner's case)", async () => {
  const d = temp(); fs.writeFileSync(d + "/old.json", "1"); const rec = recorder(d, memory(), LIMITS, []); await rec.ready("s", "m");
  fs.writeFileSync(d + "/demo_probe.json", "{}"); fs.writeFileSync(d + "/demo_probe.err", ""); fs.rmSync(d + "/old.json"); rec.finish("s");
  const got = await rec.get("s", "m"); assert.deepEqual(got.files, []);
  assert.deepEqual(names(got.outside), [["demo_probe.err", "added"], ["demo_probe.json", "added"], ["old.json", "deleted"]]); assert.ok(got.outside.every((f) => f.who === "out" && f.patch === undefined)); clean(d);
});
test("two chats in one folder: each reply gets its own edits only", async () => {
  const d = temp(); for (const f of ["a", "b", "both"]) fs.writeFileSync(`${d}/${f}.txt`, "1\n");
  const rec = recorder(d, memory(), LIMITS, []); await rec.ready("A", "a1"); await rec.ready("B", "b1");
  await use(rec, "A", "edit", { path: "a.txt" }, () => fs.writeFileSync(d + "/a.txt", "2\n"));
  await use(rec, "B", "shell", { command: "echo 2 > b.txt" }, () => fs.writeFileSync(d + "/b.txt", "2\n"));
  await use(rec, "A", "edit", { path: "both.txt" }, () => fs.writeFileSync(d + "/both.txt", "1\nA\n")); await wait(60);
  await use(rec, "B", "edit", { path: "both.txt" }, () => fs.writeFileSync(d + "/both.txt", "1\nA\nB\n"));
  rec.finish("A"); rec.finish("B"); const a = await rec.get("A", "a1"), b = await rec.get("B", "b1");
  assert.deepEqual([names(a.files), names(b.files)], [[["a.txt", "modified"], ["both.txt", "modified"]], [["b.txt", "modified"], ["both.txt", "modified"]]]);
  assert.match(a.files[1].patch, /\+A/); assert.doesNotMatch(a.files[1].patch, /\+B/); assert.match(b.files[1].patch, /\+B/); assert.doesNotMatch(b.files[1].patch, /\+A/);
  assert.ok(a.outside.some((f) => f.file === "b.txt" && f.who === "other" && f.sid === "B")); clean(d);
});
test("a chat writes while another chat's command is still running", async () => {
  const d = temp(), rec = recorder(d, memory(), LIMITS, []); await rec.ready("A", "a1"); await rec.ready("B", "b1");
  await use(rec, "A", "shell", { command: "build" }, async () => { fs.writeFileSync(d + "/out.js", "x\n"); await use(rec, "B", "write", { path: "b.md" }, () => fs.writeFileSync(d + "/b.md", "b\n")); });
  rec.finish("A"); rec.finish("B"); const a = await rec.get("A", "a1"), b = await rec.get("B", "b1");
  assert.deepEqual(names(a.files), [["out.js", "added"]]); assert.deepEqual(names(b.files), [["b.md", "added"]]); assert.deepEqual(names(b.outside), [["out.js", "added"]]); clean(d);
});
test("tools running together, a background command, and an unknown new tool", async () => {
  const d = temp(); fs.writeFileSync(d + "/a.txt", "1\n"); const rec = recorder(d, memory(), LIMITS, []); await rec.ready("s", "m");
  await Promise.all([use(rec, "s", "edit", { path: "a.txt" }, async () => { await wait(20); fs.writeFileSync(d + "/a.txt", "2\n"); }), use(rec, "s", "shell", { command: "x" }, async () => { fs.writeFileSync(d + "/one.txt", "1\n"); await wait(40); fs.writeFileSync(d + "/two.txt", "2\n"); }), use(rec, "s", "write", { path: "w.txt" }, () => fs.writeFileSync(d + "/w.txt", "w\n"))]);
  await use(rec, "s", "shell", { command: "server &", background: true }, () => {}, true); await wait(30); fs.writeFileSync(d + "/late.log", "l\n");
  await use(rec, "s", "some_future_tool", { any: 1 }, () => fs.writeFileSync(d + "/future.txt", "f\n"));
  rec.finish("s"); const got = await rec.get("s", "m"); assert.deepEqual(got.outside, []); assert.deepEqual(names(got.files).map((x) => x[0]), ["a.txt", "future.txt", "late.log", "one.txt", "two.txt", "w.txt"]); clean(d);
});
test("a subagent's edits belong to the reply that started it", async () => {
  const d = temp(), rec = recorder(d, memory(), LIMITS, [], async (sid) => (sid === "kid" ? "dad" : sid)); await rec.ready("dad", "m");
  await use(rec, "dad", "task", { prompt: "x" }, async () => { await rec.ready("kid", "k"); await use(rec, "kid", "write", { path: "k.txt" }, () => fs.writeFileSync(d + "/k.txt", "k\n")); rec.finish("kid"); });
  rec.finish("dad"); const got = await rec.get("dad", "m"); assert.deepEqual(names(got.files), [["k.txt", "added"]]); assert.deepEqual(got.outside, []); clean(d);
});
test("two commands at the same moment: the one that names the file, or 'not sure'", () => {
  const w = (family, text, files) => ({ sid: family, family, root: path.resolve("/w"), from: 0, to: 100, files: files || null, text }), f = path.resolve("/w/x.txt"), at = (work) => judge(work, "A", f, { mtime: 50 }, 0, 100).who;
  assert.equal(at([w("A", "echo > x.txt"), w("B", "ls")]), "own"); assert.equal(at([w("A", "ls"), w("B", "echo > x.txt")]), "other"); assert.equal(at([w("A", "make"), w("B", "make")]), "unsure");
  assert.equal(at([]), "out"); assert.equal(judge([{ ...w("A", "make"), to: 20 }], "A", f, { mtime: 80 }, 0, 100).who, "out");                                                                                // اتكتب بعد ما الأمر خلص
  assert.ok(wentOn({ result: { content: [{ type: "text", text: "Command moved to the background (shell ID: x)." }] } })); assert.ok(!wentOn({ result: { content: [{ type: "text", text: "(no output, exit code 0)" }], metadata: { status: "completed" } } })); assert.ok(!wentOn({ status: "error" }));
});
test("a file outside the folder, a folder that is too big, and a Git folder", async () => {
  const d = temp(), other = temp(); for (let i = 0; i < 6; i++) fs.writeFileSync(`${d}/${i}.txt`, "x\n"); fs.writeFileSync(other + "/o.md", "a\n");
  const rec = recorder(d, memory(), { ...LIMITS, files: 5 }, []);
  await use(rec, "s", "write", { path: other + "/o.md" }, () => fs.writeFileSync(other + "/o.md", "b\n")); await rec.before("s", "m-s", "lost", "edit", { path: "1.txt" }); fs.writeFileSync(d + "/1.txt", "y\n");         // أداة ماردّتش قبل نهاية الرد
  fs.writeFileSync(d + "/2.txt", "y\n"); rec.finish("s");
  const got = await rec.get("s", "m-s"); assert.equal(got.partial, true); assert.deepEqual(got.files.map((f) => path.basename(f.file)).sort(), ["1.txt", "o.md"]);
  fs.mkdirSync(d + "/.git"); assert.ok(hasGit(d)); const g = recorder(d, memory(), LIMITS, []); await g.ready("s", "m-s"); fs.writeFileSync(d + "/3.txt", "outside\n");
  await use(g, "s", "edit", { path: "1.txt" }, () => fs.writeFileSync(d + "/1.txt", "z\n")); g.finish("s");
  const r = await g.get("s", "m-s"); assert.equal(r.git, true); assert.equal(r.partial, false); assert.deepEqual(names(r.files), [["1.txt", "modified"]]); assert.deepEqual(names(r.outside), [["3.txt", "modified"]]);
  clean(d, other);
});
test("paths are read from every editing tool", () => {
  const r = path.resolve("/w"), n = (t, i) => targets(t, i, r).map((p) => path.relative(r, p).replaceAll("\\", "/"));
  assert.deepEqual(n("edit", { path: "a" }), ["a"]); assert.deepEqual(n("write", { filePath: "b/c" }), ["b/c"]); assert.deepEqual(n("read", { path: "a" }), []);
  assert.deepEqual(n("apply_patch", { patchText: "*** Begin Patch\n*** Update File: x.js\n*** Move to: y.js\n*** Add File: z.js\n" }), ["x.js", "y.js", "z.js"]);
});
