// Transcribes the voice notes voice-bridge asks for, through any service that offers OpenAI's /audio/transcriptions address.
// In: one JSON request on stdin. Out: one line {"event":"result", ...}, and the same result in <state-dir>/jobs/<job_key>.json,
// which is where the add-on looks when a long voice finishes after the chat was closed.
import fs from "node:fs";
import path from "node:path";

const stateDir = process.argv[process.argv.indexOf("--state-dir") + 1];
let raw = "";
for await (const chunk of process.stdin.setEncoding("utf8")) raw += chunk;
const req = JSON.parse(raw), set = req.settings || {};
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return {}; } };
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, JSON.stringify(o, null, 2)); fs.renameSync(`${f}.tmp`, f); };
const jobFile = path.join(stateDir, "jobs", `${req.job_key}.json`), now = () => new Date().toISOString();
const job = (o) => write(jobFile, { ...read(jobFile), ...o, updated: now() });
const fail = (code, message) => Object.assign(new Error(message), { code });

async function transcribe(f) {
  if (!set.url) throw fail("NOT_CONFIGURED", 'set "api_url" in the add-on options');
  const key = set.key_env ? process.env[set.key_env] : "";
  if (set.key_env && !key) throw fail("NOT_CONFIGURED", `environment variable ${set.key_env} is empty`);
  const form = new FormData();
  form.set("model", set.model); form.set("response_format", "json");
  form.set("file", new Blob([fs.readFileSync(f.path)]), f.name);
  const r = await fetch(set.url, { method: "POST", headers: key ? { Authorization: `Bearer ${key}` } : {}, body: form, signal: AbortSignal.timeout(600000) });
  const text = await r.text();
  if (!r.ok) throw fail("SERVICE_ERROR", `HTTP ${r.status}: ${text.slice(0, 200)}`);
  const said = String(JSON.parse(text).text || "").trim();
  if (!said) throw fail("EMPTY_TRANSCRIPT", `no speech found in ${f.name}`);
  return said;
}

let out;
try {
  job({ status: "running", worker_pid: process.pid, worker_started: now() });
  const items = [];
  for (const [i, f] of req.files.entries()) {
    const text = await transcribe(f);
    items.push({ index: i + 1, original_name: f.name, sha256: f.sha256, text });
    const c = path.join(stateDir, "cache", `${f.sha256}.json`), old = read(c);
    write(c, { sha256: f.sha256, by_model: { ...old.by_model, [set.model]: { status: "done", text, updated: now() } }, updated: now() });
  }
  job({ status: "done", result: { items }, error: null });
  out = { event: "result", status: "ok", items };
} catch (e) {
  const error = { code: e.code && /^[A-Z_]+$/.test(e.code) ? e.code : "WORKER_ERROR", message: String(e.message || e), files: (req.files || []).map((f) => f.name) };
  job({ status: "failed", error });
  out = { event: "result", status: "error", error };
}
process.stdout.write(JSON.stringify(out) + "\n");
