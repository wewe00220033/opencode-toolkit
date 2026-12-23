// فحص الإضافة على OpenCode الحقيقي بعد أي تحديث: node live-check.mjs [صورة.png]
// بيشغّل نسخة منفصلة بمزود وهمي في مجلد مؤقت، فمابيلمسش محادثاتك ولا إعداداتك. بيخلص في أقل من دقيقة.
import { spawn } from "node:child_process"; import { createServer } from "node:http"; import { once } from "node:events";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath } from "node:url";
const ME = path.dirname(fileURLToPath(import.meta.url)), ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "turn-review-check-")), WORK = path.join(ROOT, "work"), kids = [], wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** أحدث نسخة سيرفر نزّلها OpenCode، أو اللي في OPENCODE_CLI. */
function findCli() {
  if (process.env.OPENCODE_CLI) return process.env.OPENCODE_CLI;
  const base = process.env.APPDATA || "", all = fs.readdirSync(base).filter((d) => /opencode/i.test(d)).flatMap((d) => { try { return fs.readdirSync(path.join(base, d, "cli")).map((v) => path.join(base, d, "cli", v, "opencode-cli.exe")); } catch { return []; } }).filter((f) => fs.existsSync(f));
  return all.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || "opencode";
}
const todo = (a, b) => ["todowrite", { todos: [["عدّل القايمة", a], ["اعمل ملف وامسح القديم", b]].map(([content, status]) => ({ content, status, priority: "medium" })) }], shell = (command) => ["shell", { command }];
const PLANS = { "شغل-أ": [todo("in_progress", "pending"), ["edit", { path: "list.txt", oldString: "two", newString: "2" }], todo("completed", "in_progress"), ["write", { path: "new.txt", content: "x\n" }], shell("rm old.txt"), shell("sleep 4"), todo("completed", "completed")], "شغل-ب": [["write", { path: "from_b.txt", content: "b\n" }], todo("in_progress", "pending"), ["write", { path: "from_b.txt", content: "b\n" }], todo("completed", "completed")], "سؤال": [] };
/** مزود وهمي: بيرد بأوامر الأدوات اللي فوق بالترتيب. */
let told = false;                                          // تعليمات الخطوات وصلت للموديل؟
const model = createServer((req, res) => {
  let body = ""; req.on("data", (d) => { body += d; }); req.on("end", async () => {
    if (req.method !== "POST") return res.end('{"data":[]}');
    told ||= body.includes("<step-list>"); const { messages, tools } = JSON.parse(body), at = messages.findLastIndex((m) => m.role === "user" && Object.keys(PLANS).some((k) => JSON.stringify(m.content).includes(k))), key = at >= 0 && Object.keys(PLANS).find((k) => JSON.stringify(messages[at].content).includes(k));
    const step = key && tools && tools.length ? PLANS[key][messages.slice(at).filter((m) => m.role === "assistant").length] : null;
    if (key === "سؤال") await wait(9000);
    const delta = step ? { role: "assistant", tool_calls: [{ index: 0, id: "call_" + messages.length, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { role: "assistant", content: "تمام." };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const c of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: step ? "tool_calls" : "stop" }]) res.write("data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m1", choices: [c] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
});
let failed = 0;
const check = (what, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failed++; console.log(ok ? "✔" : "✖", what, ok ? "" : `\n   طلع: ${JSON.stringify(got)}\n   المفروض: ${JSON.stringify(want)}`); };
try {
  fs.mkdirSync(WORK); fs.mkdirSync(path.join(ROOT, "config", "opencode"), { recursive: true });
  for (const [f, t] of [["list.txt", "one\ntwo\n"], ["old.txt", "old\n"], ["mine.txt", "m\n"]]) fs.writeFileSync(path.join(WORK, f), t);
  model.listen(0, "127.0.0.1"); await once(model, "listening");
  fs.writeFileSync(path.join(ROOT, "config", "opencode", "opencode.json"), JSON.stringify({ experimental: { todo: true }, plugins: [ME.replaceAll("\\", "/")], model: "mock/m1", permission: "allow", providers: { mock: { name: "mock", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "x" }, models: { m1: { name: "m1" } } } } }));
  const env = { ...process.env, ...Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((k) => [`XDG_${k}_HOME`, path.join(ROOT, k.toLowerCase())])) }, cli = findCli(), port = 20000 + Math.floor(Math.random() * 20000);
  console.log("OpenCode:", path.basename(path.dirname(cli)));
  const server = spawn(cli, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: WORK, env, stdio: ["ignore", "pipe", "pipe"] }); kids.push(server);
  let out = "", pass; for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { out += d; });
  for (let i = 0; !pass && i < 150; i++) { await wait(200); pass = (/server password (\S+)/.exec(out) || [])[1]; }
  if (!pass) throw new Error("السيرفر ماقامش");
  const call = async (method, url, body) => { const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { Authorization: "Basic " + Buffer.from("opencode:" + pass).toString("base64"), "Content-Type": "application/json" }, body: body && JSON.stringify(body) }), t = await r.text(); if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null; };
  const chat = async (title) => (await call("POST", "/api/session", { location: { directory: WORK }, model: { providerID: "mock", id: "m1" }, title })).data.id, say = (id, text) => call("POST", `/api/session/${id}/prompt`, { text });
  const idle = async (id) => { for (let i = 0; i < 150; i++) { const t = (await call("GET", `/api/session/${id}`)).data.time; if (t.idle && t.idle >= (t.busy || 0)) return; await wait(200); } throw new Error("الرد ماخلصش"); };
  const [a, b, c] = [await chat("أ"), await chat("ب"), await chat("ج")];
  await Promise.all([say(a, "شغل-أ"), say(c, "سؤال")]); await wait(1500); await say(b, "شغل-ب");
  await Promise.all([a, b].map(idle)); fs.rmSync(path.join(WORK, "mine.txt")); await idle(c);          // «حد بيمسح ملف بإيده» والمحادثة التالتة لسه بترد
  await wait(1200);
  const record = async (id) => { const m = (await call("GET", `/api/session/${id}/message?limit=50`)).data.find((x) => x.type === "assistant"), r = await call("POST", `/api/rpc/turn-review/get?${new URLSearchParams({ "location[directory]": WORK })}`, { input: { sessionId: id, messageId: m.id } }), d = r.output || (r.data && (r.data.output || r.data)) || r; return { files: d.files.map((f) => `${f.file} ${f.status}`).sort(), outside: d.outside.map((f) => `${f.file} ${f.status}`).sort() }; };
  const [A, B, C] = [await record(a), await record(b), await record(c)];
  const tried = (await call("GET", `/api/session/${b}/message?limit=50`)).data.toReversed().filter((m) => m.type === "assistant").flatMap((m) => m.content).filter((p) => p.type === "tool").map((p) => `${p.name} ${p.state.status}`);
  check("الموديل بيوصله إن الخطوات إجبارية", told, true);
  check("أول تعديل من غير خطوات بيترفض، وبعد ما يكتبها بيتقبل", tried, ["write error", "todowrite completed", "write completed", "todowrite completed"]);
  check("الرد بياخد اللي عمله بنفسه: معدّل وجديد وممسوح", A.files, ["list.txt modified", "new.txt added", "old.txt deleted"]);
  check("تعديل المحادثة التانية بيتكتب «من برّه»", A.outside.includes("from_b.txt added"), true);
  check("المحادثة التانية ليها ملفها بس", B.files, ["from_b.txt added"]);
  check("رد من غير تعديل مابياخدش حاجة", C.files, []);
  check("المسح بالإيد أثناء الرد بيتكتب «من برّه»", C.outside.includes("mine.txt deleted"), true);
  const app = path.join(process.env.LOCALAPPDATA || "", "Programs", "ai.opencode.desktop", "opencode-desktop.exe"), png = process.argv[2] && path.resolve(process.argv[2]);
  if (png && fs.existsSync(app)) {
    const home = path.join(ROOT, "home"); for (const d of ["Roaming", "Local"]) fs.mkdirSync(path.join(home, d), { recursive: true });
    fs.rmSync(png, { force: true });
    const shot = spawn(app, ["--snap", png, "--realtime", "--at", "9", "--size", "1000x860", "--theme", "dark", "--live", "--no-local-server", "--server", `http://127.0.0.1:${port}`, "--session", a, "--plugin-dir", path.join(ME, "gui")], { env: { ...env, USERPROFILE: home, HOME: home, APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local"), OPENCODE_SERVER_URL: `http://127.0.0.1:${port}`, OPENCODE_SERVER_PASSWORD: pass }, stdio: "ignore" }); kids.push(shot);
    await Promise.race([once(shot, "exit"), wait(40000)]); check("الصورة اتاخدت، بص عليها: " + png, fs.existsSync(png), true);
  }
} catch (e) { failed++; console.log("✖", e.message); } finally {
  for (const k of kids) k.kill(); model.close(); model.closeAllConnections(); await wait(500);
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }); } catch { /* مجلد مؤقت */ }
}
console.log(failed ? `فيه ${failed} مشكلة` : "كله شغال"); process.exit(failed ? 1 : 0);
