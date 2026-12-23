// الكارت نفسه على شاشة وهمية: بنضغط على السهم زي المالك ونبص على اللي ظهر.
import test from "node:test"; import assert from "node:assert/strict"; import Module, { createRequire } from "node:module";
const require = createRequire(import.meta.url), signal = () => { let v = 0; const on = []; return { Connect: (f) => on.push(f), Fire: () => { v++; on.forEach((f) => f()); }, Version: () => v }; };
const node = (type) => (a, b) => ({ type, props: (Array.isArray(a) || typeof a === "string" ? b : a) || {}, text: typeof a === "string" ? a : (a && a.text) || "", kids: Array.isArray(a) ? a : Array.isArray(b) ? b : [] });
const ui = new Proxy({}, { get: (_, type) => (type === "hex" ? (x) => x : node(type)) });
const all = (n, out = []) => { if (n) { out.push(n); n.kids.forEach((k) => all(k, out)); } return out; }, words = (n) => all(n).map((x) => x.text).filter(Boolean).join(" | ");

/** يرسم كارت رد عمل الملفات دي، ويرجّع دالة تعيد الرسم. */
async function draw(files, names) {
  const slots = {}, opened = [], load = Module._load;
  Module._load = function (id, ...rest) { return id === "@opencode/plugin" ? { defineWindow: (f) => f } : id === "@opencode/ui" ? ui : load.call(this, id, ...rest); };
  globalThis.task = { spawn: (f) => f(), delay: () => {} };
  let start; try { delete require.cache[require.resolve("../gui/init.js")]; start = require("../gui/init.js"); } finally { Module._load = load; }
  const todo = { type: "tool", name: "todowrite", time: { created: 1000 }, state: { status: "completed", input: { todos: [{ content: "خطوة سرية", status: "completed" }] } } };
  const services = {
    Server: { IsLive: () => true, EncodeUri: String, Connected: signal(), OnEvent: () => signal(), RequestAsync: async (_, url) => ({ ok: true, json: /message/.test(url) ? [{ id: "m", type: "assistant", content: [todo], time: { completed: 9000 } }, { id: "u", type: "user" }] : [] }), RpcAsync: async () => ({ ok: true, json: { output: { v: 2, files, outside: [], names } } }) },
    Timeline: { Changed: signal(), Turns: () => [{ role: "user", messageId: "u" }, { role: "assistant", completed: true, messageId: "m" }] },
    Sessions: { RoutedChanged: signal(), Routed: () => ({ id: "s" }), Get: () => null }, Workspace: { OpenFile: (...a) => opened.push(a[1]) }, Store: { Value: () => ({ Get: () => false, Set() {}, Version: () => 0 }) },
  };
  start({ GetService: (n) => services[n], CreateSignal: signal, AddSlot: (s) => { slots[s.id] = s; } });
  await new Promise((r) => setTimeout(r, 20));
  const view = { dark: true, Handler: (f) => f, Memo: (_, __, f) => f() };
  return { opened, paint: () => slots["turn-review"].render(view, { completed: true, sessionId: "s", messageId: "m" }) };
}
const file = (name, status, additions, deletions) => ({ file: name, status, additions, deletions, patch: "@@ -1 +1 @@\n-قديم\n+جديدة" }), press = (tree, label) => all(tree).find((n) => String(n.props.label || n.text).includes(label)).props.onPress();
const THREE = [file("C:/w/بروكسي/00_الفهرس.md", "added", 32, 0), file("C:/w/a.py", "modified", 4, 1), file("C:/w/b.txt", "deleted", 0, 7)];

test("both lists start closed and still say everything; the arrow opens and closes each one alone", async () => {
  const { paint } = await draw(THREE); let t = words(paint());
  for (const w of ["1/1", "3 ملفات", "1 جديد", "1 اتعدّل", "1 اتمسح", "+36", "−8"]) assert.ok(t.includes(w), w + " / " + t);
  for (const w of ["خطوة سرية", "الفهرس", "a.py"]) assert.ok(!t.includes(w), w);
  press(paint(), "3 ملفات"); t = words(paint()); assert.ok(t.includes("00_الفهرس.md") && t.includes("a.py") && !t.includes("خطوة سرية") && !t.includes("قديم"));
  press(paint(), "الخطوات"); assert.ok(words(paint()).includes("خطوة سرية"));
  press(paint(), "3 ملفات"); assert.ok(!words(paint()).includes("a.py"));
});
test("no path is shown anywhere, and «افتح» still gets the real one", async () => {
  for (const mode of [undefined, "name", "folder", "off"]) {
    const { paint, opened } = await draw(THREE, mode); press(paint(), "راجع التعديلات"); const tree = paint(), shown = all(tree).flatMap((n) => [n.text, n.props.label, n.props.help]).join(" ");
    assert.ok(!shown.includes("C:") && words(tree).includes("قديم"), mode); assert.equal(shown.includes("الفهرس"), mode !== "off"); assert.equal(words(tree).includes("بروكسي/00"), mode === "folder");
    all(tree).find((n) => n.text === "افتح").props.onPress(); assert.deepEqual(opened, ["C:/w/بروكسي/00_الفهرس.md"]);
    press(paint(), "اقفل الكل"); assert.ok(!words(paint()).includes("قديم") && !words(paint()).includes("a.py"));
  }
});
