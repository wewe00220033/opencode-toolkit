import test from "node:test"; import assert from "node:assert/strict"; import { createRequire } from "node:module";
import { makePatch } from "../core.mjs";
const { isInternal, SECRET, hideSecret, filesText, howMany, fileLabels, noPaths, countPatch, parsePatch, mergeFiles, toolFiles, touched, sortOut, todosOf, planOf, turnSteps, runningCalls, weights, fold, lasted } = createRequire(import.meta.url)("../gui/logic.js");
const GIT = "diff --git a/m.sql b/m.sql\nindex 1..2 100644\n--- a/m.sql\n+++ b/m.sql\n@@ -1,3 +1,3 @@\n one\n--- old comment\n+++ new\n two\n\\ No newline at end of file\n";
test("lines that look like headers are still counted and shown", () => {
  assert.deepEqual(countPatch(GIT), { additions: 1, deletions: 1 });
  assert.deepEqual(parsePatch(GIT, 99).lines.map((l) => [l.kind, l.oldNo, l.newNo, l.text]), [["ctx", 1, 1, "one"], ["del", 2, null, "-- old comment"], ["add", null, 2, "++ new"], ["ctx", 3, 3, "two"]]);
});
test("reads our own patches, keeps empty lines, and cuts long ones", () => {
  const p = makePatch("a\n\nb\n", "a\n\nc\r\n"); assert.deepEqual(parsePatch(p.patch, 99).lines.map((l) => l.text), ["a", "", "b", "c"]);
  const long = makePatch("", Array.from({ length: 30 }, (_, i) => i).join("\n")); const cut = parsePatch(long.patch, 10); assert.deepEqual([cut.lines.length, cut.hidden], [10, 20]);
});
test("old chats: only this reply's edits, oldest first, and new files from write", () => {
  const tool = (name, input, extra) => ({ type: "tool", name, state: { status: "completed", input, ...extra } }), patch = (n) => ({ metadata: { files: [{ file: "a", patch: `@@ -1,1 +1,1 @@\n-${n}\n+${n + 1}`, additions: 1, deletions: 1 }] } });
  const messages = [{ id: "5", type: "assistant", content: [tool("edit", {}, patch(9))] }, { id: "4", type: "user" }, { id: "3", type: "assistant", content: [tool("edit", {}, patch(2)), tool("write", { path: "n", content: "x\ny\n" }, { content: [{ text: "Created file successfully: n" }] })] },
    { id: "2", type: "assistant", content: [tool("edit", {}, patch(1)), { type: "tool", name: "edit", state: { status: "error" } }] }, { id: "1", type: "user" }, { id: "0", type: "assistant", content: [tool("edit", {}, patch(5))] }];
  const got = toolFiles(messages, "3"); assert.deepEqual(got.map((f) => [f.file, f.additions, f.deletions]), [["a", 2, 2], ["n", 2, 0]]); assert.ok(got[0].patch.indexOf("+2") < got[0].patch.indexOf("+3"));
  assert.deepEqual(toolFiles(messages, "nope"), []); assert.equal(mergeFiles([{ file: "x", patch: " " }]).length, 0);
});
test("secret files stay hidden even when Git sends their content", async () => {
  assert.deepEqual(hideSecret({ file: "a/.env", status: "modified", patch: "@@ -1 +1 @@\n-K=1\n+K=2", additions: 1, deletions: 1 }), { file: "a/.env", status: "modified", additions: 0, deletions: 0, patch: "", note: "secret" });
  const { isSecret } = await import("../core.mjs"); for (const n of [".env", "keys.txt", "app.js", "accounts_a.json"]) assert.equal(SECRET.test(n), isSecret(n));
});
test("provider state files are left out", () => assert.deepEqual([".agent-state/a.json", "x/.agent-state/b", "C:\\w\\.agent-state\\c", "agent-state/a", "a.agent-state"].map(isInternal), [true, true, true, false, false]));
test("file names never carry a path, and twins get their folder", () => {
  const list = ["C:\\w\\بروكسي\\00_الفهرس.md", "D:/x/a/index.js", "b/index.js", "list.txt"];
  assert.deepEqual(fileLabels(list), ["00_الفهرس.md", "a/index.js", "b/index.js", "list.txt"]);
  assert.deepEqual(fileLabels(list, "folder"), ["بروكسي/00_الفهرس.md", "a/index.js", "b/index.js", "list.txt"]);
  assert.deepEqual(fileLabels(list, "off"), ["ملف 1", "ملف 2", "ملف 3", "ملف 4"]);
});
test("a full path inside a step becomes its last name, and normal text stays", () => {
  assert.equal(noPaths('شغّل python "C:\\my work\\a.py" D:/x/b.txt'), "شغّل python a.py b.txt"); assert.equal(noPaths("اقرا /home/u/x.md، وبعدها"), "اقرا x.md، وبعدها");
  for (const s of ["3/5 و1/2", "https://github.com/a/b", "npm run a/b", "أحمد/محمود", "/goal"]) assert.equal(noPaths(s), s);
  assert.equal(todosOf({ todos: [{ content: "عدّل C:\\w\\a.md", status: "pending" }] })[0].text, "عدّل a.md");
});
test("Arabic counts", () => assert.deepEqual([1, 2, 5, 12].map(filesText), ["ملف واحد اتغيّر", "ملفين اتغيّروا", "5 ملفات اتغيّرت", "12 ملف اتغيّر"]) || assert.deepEqual([1, 2, 8, 12].map(howMany), ["ملف واحد", "ملفين", "8 ملفات", "12 ملف"]));
test("steps of one reply: circles, count and how long each took", () => {
  const todo = (at, ...states) => ({ type: "tool", name: "todowrite", time: { created: at, completed: at }, state: { status: "completed", input: { todos: states.map((status, i) => ({ content: "s" + i, status })) } } }), say = (id, ...content) => ({ id, type: "assistant", content, time: { completed: 400000 } });
  const m = [say("4", todo(300000, "completed", "in_progress")), say("3", todo(120000, "in_progress", "pending")), { id: "2", type: "user" }, say("1", todo(1000, "completed"))];
  const p = turnSteps(m, "4"); assert.deepEqual([p.done, p.percent, p.took], [1, 50, "4m 40s"]); assert.deepEqual(p.steps.map((s) => [s.text, s.state, s.took]), [["s0", "completed", "3m"], ["s1", "in_progress", ""]]);
  assert.deepEqual(turnSteps(m, "3"), p);                              // أول رسالة في الرد أو آخرها، نفس النتيجة
  assert.equal(turnSteps(m, "1").took, ""); assert.equal(turnSteps([say("9")], "9"), null); assert.equal(turnSteps(m, "nope"), null);
  assert.deepEqual([300, 1000, 11000, 59600, 65000, 120000, 3720000, 7200000].map((ms) => lasted(1, ms + 1)), ["<1s", "1s", "11s", "1m", "1m 5s", "2m", "1h 2m", "2h"]); assert.equal(lasted(5, 5), "");
});
const f = (file, extra) => ({ file, status: "modified", patch: "@@ -1 +1 @@\n-a\n+b", additions: 1, deletions: 1, ...extra }), only = (r) => [r.files.map((x) => x.file), r.outside.map((x) => x.file)];
test("old recordings: a reply with no editing tool gets nothing, and one that edited keeps its files", () => {
  const tool = (name, input) => ({ type: "tool", name, state: { status: "completed", input } }), chat = (...content) => [{ id: "2", type: "assistant", content }, { id: "1", type: "user" }], rec = { files: [f("probe.json"), f("list.txt")] };
  assert.deepEqual(only(sortOut([], rec, touched(chat({ type: "text", text: "busy" }), "2"))), [[], ["probe.json", "list.txt"]]);
  assert.deepEqual(only(sortOut([], rec, touched(chat(tool("read", { path: "probe.json" }), tool("edit", { path: "C:\\w\\list.txt" })), "2"))), [["list.txt"], ["probe.json"]]);
  assert.deepEqual(only(sortOut([], rec, touched(chat(tool("shell", { command: "x" })), "2"))), [["probe.json", "list.txt"], []]);
  assert.deepEqual(only(sortOut([], rec, touched([], "2"))), [["probe.json", "list.txt"], []]);                      // الرد مش ظاهر في السجل: مانخبّيش حاجة
});
test("Git folders: OpenCode's list is split by who made each change", () => {
  const git = [f("sub/mine.js"), f("sub/theirs.js"), f("dist/tracked.js")], rec = { v: 2, git: true, whole: true, ran: false, files: [f("mine.js", { direct: true }), f("ignored.log"), f("ignored-but-written.txt", { direct: true })], outside: [{ file: "theirs.js", status: "modified", who: "other", sid: "B" }] };
  assert.deepEqual(only(sortOut(git, rec, { names: [], ran: false })), [["sub/mine.js", "ignored-but-written.txt"], ["sub/theirs.js", "dist/tracked.js"]]);
  assert.deepEqual(only(sortOut(git, { ...rec, ran: true }, null))[0], ["sub/mine.js", "dist/tracked.js", "ignored-but-written.txt"]);
  assert.deepEqual(only(sortOut([], { v: 2, git: false, whole: true, files: [f("a")], outside: [{ file: "b", who: "out" }] }, null)), [["a"], ["b"]]);
});
test("steps come from any steps tool, live or finished, and long lists fold around the running one", () => {
  assert.deepEqual(todosOf({ plan: [{ step: "x", status: "pending" }, { step: "y", status: "cancelled" }] }), [{ text: "x", state: "pending" }]); assert.equal(todosOf({ todos: "x" }), null); assert.equal(todosOf({ items: [{ id: 1 }] }), null); assert.equal(todosOf(null), null);
  const call = (name, status) => ({ id: "2", type: "assistant", content: [{ type: "tool", name, time: { created: 5 }, state: { status, input: { todos: [{ content: "s", status: "in_progress" }] } } }] });
  const now = (m) => planOf(runningCalls(m), 9, true);
  assert.equal(now([call("todowrite", "running"), { id: "1", type: "user" }]).steps[0].text, "s"); assert.equal(now([call("todowrite_v2", "completed")]).steps.length, 1); assert.equal(now([call("todowrite", "error")]), null); assert.deepEqual(runningCalls([]), []);
  const s = Array.from({ length: 12 }, (_, i) => ({ text: i, state: i < 6 ? "completed" : i === 6 ? "in_progress" : "pending" })), r = fold(s, 7); assert.deepEqual([r.above, r.shown.length, r.below, r.shown[2].text], [4, 7, 1, 6]);
  assert.deepEqual([fold(s, 12).above, fold(s.map((x) => ({ ...x, state: "completed" })), 7).below], [0, 0]);
});
test("a model that wrote no steps: they are built from what it really did", () => {
  const c = (at, name, input, failed) => ({ at, name, input, failed }), calls = [c(1000, "read", { path: "src/a.js" }), c(2000, "read", { path: "b.js" }), c(3000, "edit", { path: "C:\\w\\a.js" }, true), c(4000, "edit", { path: "C:\\w\\a.js" }), c(15000, "shell", { command: "npm test\nnpm run x" }), c(16000, "new_tool", {})];
  const p = planOf(calls, 20000); assert.deepEqual(p.steps.map((s) => [s.text, s.state, s.took]), [["قرا a.js و b.js", "completed", "3s"], ["عدّل a.js", "completed", "11s"], ["شغّل npm test", "completed", "1s"], ["استخدم new_tool", "completed", "4s"]]); assert.deepEqual([p.auto, p.done, p.took], [true, 4, "19s"]);
  const live = planOf(calls.slice(0, 4), 9000, true); assert.deepEqual(live.steps.map((s) => [s.state, s.took]), [["completed", "3s"], ["in_progress", "5s"]]);
  assert.equal(planOf([], 5), null); assert.equal(planOf([c(1, "todowrite", {})], 5), null);
  const own = planOf([...calls, c(17000, "todowrite", { todos: [{ content: "s", status: "in_progress" }] })], 20000, true); assert.deepEqual([own.auto, own.steps[0].text, own.steps[0].took], [undefined, "s", "3s"]);                   // أول ما الموديل يكتب خطواته، دي اللي بتتعرض
  assert.equal(planOf([c(1, "patch", { patchText: "*** Update File: x/y.txt\n*** Add File: z.txt" })], 9).steps[0].text, "عدّل y.txt و z.txt"); assert.equal(planOf(["a", "b", "c"].map((f) => c(1, "write", { path: f })), 9).steps[0].text, "عدّل ملفات (3)");
});
test("each piece of the bar is as long as its step", () => {
  const s = (state, ms) => ({ state, ms }); assert.deepEqual(weights([s("completed", 1000), s("completed", 11000), s("in_progress", 2000), s("pending", 0)]), [10, 110, 60, 60]);
  assert.deepEqual(weights([s("in_progress", 30000), s("pending", 0)]), [300, 10]); assert.deepEqual(weights([s("completed", 20)]), [1]); assert.deepEqual(weights([s("completed", 0), s("completed", 4000)]), [40, 40]);
});
