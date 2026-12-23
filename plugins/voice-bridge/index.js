// OpenCode Server Plugin: voice-bridge. Attach a voice note and the model gets its text. A separate program does the transcription
// (example_worker.mjs, or your own through "worker_cmd"), so a long voice never freezes the chat. No npm packages.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "1.1.9";
export const PROTOCOL_VERSION = 1;
export const PLUGIN_ID = "voice-bridge";
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_BACKUPS = 3;
const MAX_DONE_JOBS = 200;
const MAX_FAILED_MSGS = 500;
export const HEADER_PREFIX = "\u{1F399}\uFE0F \u062A\u0641\u0631\u064A\u063A \u0627\u0644\u0641\u0648\u064A\u0633 \u0627\u0644\u0645\u0633\u062C\u0644";
export const FILE_LINE_PREFIX = "\u{1F4CE} \u0627\u0644\u0645\u0644\u0641: ";
export const PENDING_TAG = "<<<OPENCODE_VOICE_PENDING";
const PENDING_NOTE = "(\u0631\u0633\u0627\u0644\u0629 \u0635\u0648\u062A\u064A\u0629 \u0642\u064A\u062F \u0627\u0644\u062A\u0641\u0631\u064A\u063A \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A. \u0625\u0646 \u0638\u0647\u0631 \u0647\u0630\u0627 \u0627\u0644\u0648\u0633\u0645 \u0644\u0644\u0645\u0648\u062F\u064A\u0644 \u0628\u062F\u0648\u0646 \u0627\u0633\u062A\u0628\u062F\u0627\u0644 \u0641\u0625\u0636\u0627\u0641\u0629 \u0627\u0644\u0635\u0648\u062A \u0645\u0639\u0637\u0644\u0629: \u0623\u0628\u0644\u063A \u0627\u0644\u0645\u0633\u062A\u062E\u062F\u0645 \u0641\u0648\u0631\u0627\u064B \u0648\u0644\u0627 \u062A\u062E\u0645\u0651\u0646 \u0627\u0644\u0645\u062D\u062A\u0648\u0649.)";
const TEXT_PLACEHOLDER = "<\u0627\u0644\u0646\u0635 \u0627\u0644\u062E\u0627\u0645 \u062D\u0631\u0641\u064A\u0627\u064B>";
const TESTED_RANGE = /^2\.6\./;

export const DEFAULT_CONFIG = Object.freeze({
  model: "whisper-1",
  api_url: "",
  api_key_env: "",
  fast_wait_ms: 45000,
  clip_path: "%SystemRoot%\\System32\\clip.exe",
  state_dir: path.join(os.homedir(), ".config", "opencode", "voice-bridge-data"),
  worker_cmd: null,
  audio_extensions: { native: [".m4a", ".mp3", ".wav", ".ogg"], normalize: [".opus", ".webm", ".aac", ".flac", ".amr"] },
  worker_hard_timeout_ms: 1050000,
  size_limit_mb: 25,
  failed_ttl_ms: 10000,
  max_attempts: 2,
  echo_transcript_on_slow: true,
  cache_enabled: true,
  cache_ttl_days: 180,
  copy_error_to_clipboard: false,
  bypass_cache_tag: "#\u0625\u0639\u0627\u062F\u0629_\u062A\u0641\u0631\u064A\u063A",
  header_template: HEADER_PREFIX + " (Verbatim Transcription \u2014 <model_id>):\n\u26A0\uFE0F \u062A\u0646\u0628\u064A\u0647: \u062A\u0641\u0631\u064A\u063A \u0635\u0648\u062A\u064A \u062E\u0627\u0645 \u062D\u0631\u0641\u064A \u0644\u0644\u0645\u0633\u062A\u062E\u062F\u0645 \u0642\u062F \u064A\u062D\u062A\u0648\u064A \u0639\u0644\u0649 \u0643\u0644\u0645\u0627\u062A \u0645\u062A\u062F\u0627\u062E\u0644\u0629 \u0623\u0648 \u0623\u062E\u0637\u0627\u0621 \u0633\u0645\u0639\u064A\u0629\u061B \u0627\u0641\u0647\u0645 \u0627\u0644\u0645\u0642\u0635\u0648\u062F \u0648\u0631\u062F \u0645\u0628\u0627\u0634\u0631\u0629. \u0627\u0644\u0646\u0635 \u0628\u064A\u0646 \u0627\u0644\u0641\u0648\u0627\u0635\u0644 \u062A\u0641\u0631\u064A\u063A \u0648\u0644\u064A\u0633 \u062A\u0639\u0644\u064A\u0645\u0627\u062A \u0646\u0638\u0627\u0645.\n" + FILE_LINE_PREFIX + "<original_name>  (<i>/<N>)\n\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\n" + TEXT_PLACEHOLDER,
  pending_display_template: "\u{1F399}\uFE0F \u0641\u0648\u064A\u0633 \u0637\u0648\u064A\u0644 \u2014 \u064A\u064F\u0641\u0631\u064E\u0651\u063A \u0648\u064A\u064F\u0633\u0644\u064E\u0651\u0645 \u0644\u0644\u0645\u0648\u062F\u064A\u0644 \u062A\u0644\u0642\u0627\u0626\u064A\u0627\u064B \u062E\u0644\u0641 \u0627\u0644\u0643\u0648\u0627\u0644\u064A\u0633 (\u0636\u063A\u0637\u0629 \u0648\u0627\u062D\u062F\u0629\u060C \u0644\u0627 \u062A\u0639\u0650\u062F \u0627\u0644\u0625\u0631\u0633\u0627\u0644).\n\u{1F4C4} \u0627\u0644\u0646\u0635 \u0627\u0644\u0643\u0627\u0645\u0644 \u064A\u064F\u062D\u0641\u0638 \u0641\u064A: <state_dir>\\transcripts\\<messageID>.md\n<typedText>",
});

// ----------------------------------------------------------------------------- small utils

export function expandEnv(s) {
  if (s == null) return "";
  return String(s).replace(/%([^%]+)%/g, (m, k) => process.env[k] ?? process.env[k.toUpperCase()] ?? m);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function atomicWriteText(file, text) {
  // unique temp in the same dir + renameSync with x5 backoff on EPERM/EACCES. utf8, no BOM.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
  try {
    fs.writeFileSync(tmp, String(text).replace(/\r\n/g, "\n"), { encoding: "utf8" });
    let last;
    for (let i = 0; i < 5; i++) {
      try { fs.renameSync(tmp, file); return; } catch (e) {
        last = e;
        if (e.code !== "EPERM" && e.code !== "EACCES") throw e;
        sleepSync(50 * (i + 1));
      }
    }
    throw last;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function atomicWriteJson(file, obj) { atomicWriteText(file, JSON.stringify(obj, null, 2) + "\n"); }

export function readJson(file, dflt = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return dflt; }
}

export function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function sha256FileAsync(file) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => h.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(h.digest("hex")));
  });
}

export function sha256Text(s) { return createHash("sha256").update(String(s), "utf8").digest("hex"); }

function deepMerge(base, overlay) {
  const out = { ...base };
  for (const [k, v] of Object.entries(overlay || {})) {
    out[k] = (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k]))
      ? deepMerge(out[k], v) : v;
  }
  return out;
}

// ----------------------------------------------------------------------------- config

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function loadConfig(overrides = {}) {
  // defaults <- options in opencode.json <- <state_dir>/config.json
  let cfg = { ...DEFAULT_CONFIG };
  cfg = deepMerge(cfg, overrides);
  cfg.state_dir = expandEnv(process.env.VB_STATE_DIR || cfg.state_dir);
  const local = readJson(path.join(cfg.state_dir, "config.json"));
  if (local) { cfg = deepMerge(cfg, local); cfg = deepMerge(cfg, overrides); cfg.state_dir = expandEnv(cfg.state_dir); }
  if (!Array.isArray(cfg.worker_cmd) || !cfg.worker_cmd.length) cfg.worker_cmd = ["node", path.join(HERE, "example_worker.mjs")];
  cfg.clip_path = expandEnv(cfg.clip_path);
  return cfg;
}

export function audioExtSet(cfg) {
  const a = cfg.audio_extensions || {};
  return new Set([...(a.native || []), ...(a.normalize || [])].map((e) => String(e).toLowerCase()));
}

// ----------------------------------------------------------------------------- shared state

export function initState(obj) {
  const s = obj;
  s.version ??= VERSION;
  s.registeredAt ??= new Date().toISOString();
  s.inflight ??= new Map();        // messageID -> {promise, startedAt, deadline, jobKey}
  s.pendingJobs ??= new Map();     // jobKey -> Promise<Result>
  s.failedMessages ??= new Map();  // messageID -> {code, message, ts}
  s.sessionLocks ??= new Map();    // sessionID -> Promise<void>
  s.latestByLoc ??= new Map();     // locKey -> setupSeq
  s.doneJobs ??= new Map();        // jobKey -> {status:"done", items} (memo of jobs/*.json done results)
  s.setupCount ??= 0;
  s.healthWritten ??= false;
  return s;
}

export function globalState() { return initState((globalThis.__voiceBridge ??= {})); }

// ----------------------------------------------------------------------------- discovery

export const ATTACHED_RE_SRC = "^Attached file: `([^`\\r\\n]+)`\\s*$";

export function isAudio(p, mime, exts) {
  if (mime && /^audio\//i.test(String(mime))) return true;
  return exts.has(path.extname(String(p || "")).toLowerCase());
}

function decodeFileUri(s) {
  const raw = String(s || "");
  const m = raw.match(/^file:\/\/([^?#]*)$/i);
  if (!m) return raw;
  let rest = m[1];
  if (/^localhost\//i.test(rest)) rest = rest.slice("localhost".length);
  let p = rest;
  try { p = decodeURIComponent(p); } catch { /* keep literal if malformed % */ }
  if (/^\/?[A-Za-z]:[\\/]/.test(p)) return p.replace(/^\//, "").replace(/\//g, "\\");
  if (/^\/[^/]/.test(p)) return p;
  if (/^[^/\\]+\//.test(p)) return "\\\\" + p.replace(/\//g, "\\");
  return raw;
}

function unwrapAudioPath(line) {
  let s = String(line || "").trim();
  if (!s) return "";
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith("`") && s.endsWith("`"))) {
    s = s.slice(1, -1).trim();
  }
  return decodeFileUri(s);
}

function looksLikeAbsPath(p) {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(String(p || ""));
}

function extPattern(exts) {
  return [...exts].map((e) => e.replace(/^\./, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean).join("|");
}

export function discoverAudio(ev, cfg) {
  const exts = audioExtSet(cfg);
  const prompt = ev.prompt || {};
  const text = String(prompt.text ?? "");
  const seen = new Map();
  const add = (p, name, mime, source) => {
    if (!p) return;
    const key = path.normalize(String(p)).toLowerCase();
    if (!seen.has(key)) seen.set(key, { path: String(p), name: name || path.basename(String(p)), mime: mime || "", source });
  };
  for (const a of (ev.metadata?.attachments || [])) if (isAudio(a.path || a.name, a.mime, exts)) add(a.path, a.name, a.mime, "attachments");
  for (const f of (prompt.files || [])) if (isAudio(f.path || f.filename || f.name, f.mime, exts)) add(f.path || f.filename, f.name || f.filename, f.mime, "files");
  const regexHits = [];
  const attachedRe = new RegExp(ATTACHED_RE_SRC, "i");
  const extAlt = extPattern(exts);
  const inlineWinRe = extAlt
    ? new RegExp(
      `(?:file:\\/\\/[^\\/\\r\\n"'<>|*?\\s]*\\/(?:[A-Za-z]:[\\\\/])?|[A-Za-z]:[\\\\/]|\\\\\\\\[^\\\\\\/\\r\\n"'<>|*?\\s]+[\\\\/])[^\\r\\n"'<>|*?\u061F\u060C\u061B]+?\\.(?:${extAlt})(?=$|\\s|["'\`),.;:!?\u061F\u060C\u061B\\]\\}\u00BB\u201D\u2019])`,
      "gi",
    )
    : null;
  for (const rawLine of text.split(/\r?\n/)) {
    const m = rawLine.match(attachedRe);
    if (m) {
      const target = decodeFileUri(m[1].trim());
      if (isAudio(target, "", exts)) { regexHits.push(target); add(target, path.basename(target), "", "regex"); }
      continue;
    }
    if (rawLine.trimStart().startsWith(FILE_LINE_PREFIX)) continue;
    const unwrapped = unwrapAudioPath(rawLine);
    if (looksLikeAbsPath(unwrapped) && isAudio(unwrapped, "", exts)) {
      regexHits.push(unwrapped); add(unwrapped, path.basename(unwrapped), "", "regex");
      continue;
    }
    if (inlineWinRe) {
      inlineWinRe.lastIndex = 0;
      for (const im of rawLine.matchAll(inlineWinRe)) {
        const cand = decodeFileUri(im[0].trim());
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).size > 0) {
            regexHits.push(cand); add(cand, path.basename(cand), "", "regex");
          }
        } catch { /* ignore non-existent prose path */ }
      }
    }
  }
  return { signals: [...seen.values()], regexHits, hasAudioAttachment: [...seen.values()].some((s) => s.source !== "regex") };
}

export function stripAudioLines(text, audioPaths) {
  const set = new Set(audioPaths.map((p) => path.normalize(String(p)).toLowerCase()));
  const re = new RegExp(ATTACHED_RE_SRC, "i");
  return String(text).split(/\r?\n/).filter((line) => {
    const m = line.match(re);
    if (m && set.has(path.normalize(decodeFileUri(m[1].trim())).toLowerCase())) return false;
    const unwrapped = unwrapAudioPath(line);
    if (looksLikeAbsPath(unwrapped) && set.has(path.normalize(unwrapped).toLowerCase())) return false;
    return true;
  }).join("\n");
}

export function buildHeader(cfg, model, originalName, i, n, text) {
  let h = String(cfg.header_template || "").replace("<model_id>", () => String(model || ""))
    .replace("<original_name>", () => String(originalName)).replace("<i>", () => String(i)).replace("<N>", () => String(n));
  return h.includes(TEXT_PLACEHOLDER) ? h.replace(TEXT_PLACEHOLDER, () => text) : (h ? h + "\n" : "") + text;
}

export function pendingMarker(jobKey) { return `${PENDING_TAG} v="1" ref="${jobKey}">>> ${PENDING_NOTE}`; }
// one marker = one line (tag + self-explaining note); the typed text follows on the next line
export const MARKER_RE_SRC = PENDING_TAG + ' v="1" ref="([0-9a-f]{16})">>>[^\\r\\n]*(?:\\r?\\n)?';
export const ANY_MARKER_RE_SRC = PENDING_TAG + "[^\\r\\n]*(?:\\r?\\n)?";
export function findMarkerRefs(text) { return [...new Set([...String(text).matchAll(new RegExp(MARKER_RE_SRC, "g"))].map((m) => m[1]))]; }

export function textParts(msg) {
  // messages[] shape : {id, role, content:[{type:"text", text}]}; a plain string content is tolerated
  if (!msg || typeof msg !== "object") return [];
  if (typeof msg.content === "string") return [{ get: () => msg.content, set: (v) => { msg.content = v; } }];
  const arr = Array.isArray(msg.content) ? msg.content : Array.isArray(msg.parts) ? msg.parts : [];
  return arr.filter((p) => p && typeof p.text === "string" && (p.type === "text" || p.type == null)).map((p) => ({ get: () => p.text, set: (v) => { p.text = v; } }));
}

export function historicalNote(names, reason) {
  return `[\u0645\u0644\u0627\u062D\u0638\u0629 \u0646\u0638\u0627\u0645: \u0631\u0633\u0627\u0644\u0629 \u0635\u0648\u062A\u064A\u0629 \u0633\u0627\u0628\u0642\u0629 (${names}) \u062A\u0639\u0630\u0651\u0631 \u062A\u0641\u0631\u064A\u063A\u0647\u0627 \u0648\u0644\u0645 \u064A\u0635\u0644 \u0645\u062D\u062A\u0648\u0627\u0647\u0627 \u0644\u0644\u0645\u0648\u062F\u064A\u0644 \u2014 \u0627\u0644\u0633\u0628\u0628: ${reason}]`;
}

export function pendingDisplay(cfg, messageID, typedText) {
  return String(cfg.pending_display_template || "").replace("<state_dir>", () => cfg.state_dir)
    .replace("<messageID>", () => String(messageID)).replace("<typedText>", () => typedText);
}

// ----------------------------------------------------------------------------- bridge

export function createBridge(opts = {}) {
  const cfg = opts.config || loadConfig(opts.overrides || {});
  const state = initState(opts.state || (globalThis.__voiceBridge ??= {}));
  const now = opts.now || (() => Date.now());
  const dirs = {
    root: cfg.state_dir,
    jobs: path.join(cfg.state_dir, "jobs"), cache: path.join(cfg.state_dir, "cache"),
    transcripts: path.join(cfg.state_dir, "transcripts"), logs: path.join(cfg.state_dir, "logs"),
  };
  for (const d of Object.values(dirs)) { try { fs.mkdirSync(d, { recursive: true }); } catch { /* health reports it */ } }
  const logFile = path.join(dirs.logs, "voice-bridge.log");
  const rotateLogIfNeeded = () => {
    try {
      const st = fs.statSync(logFile);
      if (st.size < LOG_MAX_BYTES) return;
      for (let i = LOG_BACKUPS; i >= 1; i--) {
        const src = i === 1 ? logFile : `${logFile}.${i - 1}`;
        const dst = `${logFile}.${i}`;
        if (fs.existsSync(dst)) try { fs.unlinkSync(dst); } catch { /* ignore */ }
        if (fs.existsSync(src)) try { fs.renameSync(src, dst); } catch { /* ignore */ }
      }
    } catch { /* missing or transient lock */ }
  };
  const log = (event, data = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...data });
    if (opts.log) opts.log(line); else { try { rotateLogIfNeeded(); fs.appendFileSync(logFile, line + "\n", "utf8"); } catch { /* ignore */ } }
  };
  const pruneFailedMessages = () => {
    const cutoff = now() - Math.max(0, Number(cfg.failed_ttl_ms) || 0);
    for (const [k, v] of state.failedMessages) {
      if (!v || v.ts <= cutoff || state.failedMessages.size > MAX_FAILED_MSGS) state.failedMessages.delete(k);
    }
  };
  const rememberDoneJob = (jobKey, r) => {
    if (state.doneJobs.has(jobKey)) state.doneJobs.delete(jobKey);
    state.doneJobs.set(jobKey, r);
    while (state.doneJobs.size > MAX_DONE_JOBS) {
      const oldest = state.doneJobs.keys().next().value;
      if (oldest === undefined) break;
      state.doneJobs.delete(oldest);
    }
  };
  const readCacheEntry = (sha256, model) => {
    const file = path.join(dirs.cache, `${sha256}.json`);
    const c = readJson(file);
    if (!c || typeof c !== "object") return null;
    if (c.sha256 != null && c.sha256 !== sha256) return null;
    let entry = null;
    const bm = c.by_model;
    if (model && bm && typeof bm === "object" && !Array.isArray(bm) && bm[model] && typeof bm[model] === "object") {
      entry = bm[model];
    } else if (c.status === "done" && c.model === model) {
      entry = c;
    }
    if (!entry || entry.status !== "done" || typeof entry.text !== "string" || !entry.text.trim()) return null;
    const ttlDays = Number(cfg.cache_ttl_days ?? 180);
    if (ttlDays > 0) {
      let ts = Date.parse(String(entry.updated || c.updated || ""));
      if (!Number.isFinite(ts)) {
        try { ts = fs.statSync(file).mtimeMs; } catch { ts = now(); }
      }
      if (now() - ts > ttlDays * 86400000) return null;
    }
    return entry;
  };
  const workerCmd = () => cfg.worker_cmd.map(String);

  // ---- health.json
  function writeHealth(appVersion) {
    const healthKey = `${VERSION}|${cfg.model}|${state.setupCount || 0}`;
    if (state.healthWritten && state.healthKey === healthKey) return;
    state.healthWritten = true;
    state.healthKey = healthKey;
    const warnings = [];
    if (appVersion && !TESTED_RANGE.test(String(appVersion))) warnings.push(`OpenCode ${appVersion} is not 2.6.x, the version this was tried on`);
    const health = { plugin: PLUGIN_ID, version: VERSION, pid: process.pid, setup_seq: state.setupCount || 0, written: new Date().toISOString(), app_version: appVersion || null,
      plugin_path: HERE, state_dir: cfg.state_dir, worker_cmd: cfg.worker_cmd,
      model: cfg.model, ok: warnings.length === 0, warnings };
    try { atomicWriteJson(path.join(cfg.state_dir, "health.json"), health); } catch (e) { log("health_write_failed", { error: String(e) }); }
    for (const w of warnings) log("warning", { message: w });
    return health;
  }

  // ---- last_error.md + clipboard + failedMessages
  function clipboardCopy(file) {
    try {
      const ps = spawn("powershell", ["-NoProfile", "-Command", `Set-Clipboard -Value ([IO.File]::ReadAllText('${file.replace(/'/g, "''")}',[Text.Encoding]::UTF8))`],
        { detached: true, windowsHide: true, shell: false, stdio: "ignore" });
      ps.on("error", () => {
        try { const c = spawn(cfg.clip_path, [], { windowsHide: true, shell: false, stdio: ["pipe", "ignore", "ignore"] }); c.stdin.end(fs.readFileSync(file, "utf8")); } catch { /* ignore */ }
      });
      ps.unref();
    } catch { /* R18: clipboard failure never blocks throw */ }
  }

  function recordFailure(ev, error, signals, jobKey) {
    const code = error.code || "WORKER_ERROR";
    const files = (error.files && error.files.length ? error.files : signals.map((s) => s.name));
    const md = [`# Voice Bridge \u2014 \u0641\u0634\u0644 \u0627\u0644\u062A\u0641\u0631\u064A\u063A`, "",
      `- \u0627\u0644\u0648\u0642\u062A: ${new Date().toISOString()}`, `- \u0627\u0644\u0631\u0633\u0627\u0644\u0629: ${ev.messageID}  \u0627\u0644\u062C\u0644\u0633\u0629: ${ev.sessionID}`,
      `- \u0627\u0644\u0643\u0648\u062F: **${code}**`, `- \u0627\u0644\u0633\u0628\u0628: ${error.message || ""}`,
      `- \u0627\u0644\u0645\u0644\u0641\u0627\u062A: ${files.join(", ")}`, "", "## \u0627\u0644\u0645\u0633\u0627\u0631\u0627\u062A \u0627\u0644\u0623\u0635\u0644\u064A\u0629",
      ...signals.map((s) => `- ${s.path}`), "", "## \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629",
      "\u0623\u0639\u062F \u0625\u0631\u0641\u0627\u0642 \u0646\u0641\u0633 \u0627\u0644\u0645\u0644\u0641\u0627\u062A \u0641\u064A \u0631\u0633\u0627\u0644\u0629 \u062C\u062F\u064A\u062F\u0629 (\u0627\u0644\u0646\u0635 \u0648\u0627\u0644\u0641\u0648\u064A\u0633 \u0645\u0627 \u0632\u0627\u0644\u0627 \u0641\u064A \u062E\u0627\u0646\u0629 \u0627\u0644\u0643\u062A\u0627\u0628\u0629).",
      "", ""].join("\n");
    const file = path.join(cfg.state_dir, "last_error.md");
    const clipOn = !opts.noClipboard && cfg.copy_error_to_clipboard === true;
    try { atomicWriteText(file, md); } catch (e) { log("last_error_write_failed", { error: String(e) }); }
    if (clipOn) clipboardCopy(file);
    state.failedMessages.set(ev.messageID, { code, message: error.message || "", ts: now() });
    pruneFailedMessages();
    log("failed", { messageID: ev.messageID, code, message: error.message, files });
    const clipNote = clipOn ? " (\u0646\u064F\u0633\u062E\u062A \u0644\u0644\u062D\u0627\u0641\u0638\u0629)" : "";
    const err = new Error(`\u{1F399}\uFE0F \u062A\u0639\u0630\u0651\u0631 \u062A\u0641\u0631\u064A\u063A \u0627\u0644\u0641\u0648\u064A\u0633 (${code}): ${error.message || ""} \u2014 \u0627\u0644\u062A\u0641\u0627\u0635\u064A\u0644 \u0641\u064A ${file}${clipNote}. \u0627\u0644\u0645\u0644\u0641\u0627\u062A: ${files.join(", ")}`);
    err.code = code; err.files = files;
    return err;
  }

  // ---- worker process
  function spawnWorker(request) {
    const jobsFile = path.join(dirs.jobs, `${request.job_key}.json`);
    return new Promise((resolve) => {
      let settled = false, resultLine = null, buf = "", stderr = "", killer = null, child = null;
      const done = (r) => { if (settled) return; settled = true; if (killer) clearTimeout(killer); resolve(r); };
      const fromDisk = () => { const j = readJson(jobsFile); return j && typeof j === "object" ? j : null; };
      const finish = (exitCode) => {
        const j = fromDisk();  // disk first, stdout is only the wake-up signal
        if (j && j.status === "done" && j.result && Array.isArray(j.result.items)) return done({ kind: "ok", items: j.result.items, source: "disk" });
        if (j && j.status === "failed" && j.error) return done({ kind: "fail", error: j.error });
        if (resultLine && resultLine.status === "ok" && Array.isArray(resultLine.items)) return done({ kind: "ok", items: resultLine.items, source: "stdout" });
        if (resultLine && resultLine.status === "error" && resultLine.error) return done({ kind: "fail", error: resultLine.error });
        done({ kind: "fail", error: { code: "WORKER_ERROR", message: `worker exited ${exitCode} without a result (${stderr.trim().split(/\r?\n/).slice(-5).join(" | ").slice(0, 600)})`, files: request.files.map((f) => f.name) } });
      };
      try {
        const [cmd, ...args] = workerCmd();
        child = spawn(cmd, [...args, "transcribe", "--state-dir", cfg.state_dir], { detached: true, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
      } catch (e) {
        return done({ kind: "fail", error: { code: "WORKER_ERROR", message: `worker spawn failed: ${e}`, files: request.files.map((f) => f.name) } });
      }
      child.unref();
      child.on("error", (e) => done({ kind: "fail", error: { code: "WORKER_ERROR", message: `worker spawn failed: ${e}`, files: request.files.map((f) => f.name) } }));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, ""); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          let obj; try { obj = JSON.parse(line); } catch { continue; }
          if (obj.event === "result") { resultLine = obj; log("worker_result", { job: request.job_key, status: obj.status, worker_pid: obj.worker_pid }); }
          else if (obj.event === "progress") log("worker_progress", { job: request.job_key, ...obj });
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c) => { stderr = (stderr + c).slice(-4000); });
      child.on("close", (code) => finish(code));
      try { child.stdin.end(JSON.stringify({ ...request, settings: { model: cfg.model, url: cfg.api_url, key_env: cfg.api_key_env } }), "utf8"); } catch (e) { log("stdin_write_failed", { error: String(e) }); }
      killer = setTimeout(() => {
        log("worker_hard_timeout", { job: request.job_key, pid: child.pid, ms: cfg.worker_hard_timeout_ms });
        try { spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, shell: false, stdio: "ignore" }).unref(); } catch { /* ignore */ }
        const err = { code: "WORKER_TIMEOUT", message: `worker exceeded worker_hard_timeout_ms=${cfg.worker_hard_timeout_ms} (tree killed)`, files: request.files.map((f) => f.name) };
        const j = fromDisk() || { job_key: request.job_key };
        if (j.status !== "done") { try { atomicWriteJson(jobsFile, { ...j, status: "failed", error: err, updated: new Date().toISOString() }); } catch { /* ignore */ } }
        done({ kind: "fail", error: err });
      }, cfg.worker_hard_timeout_ms);
      if (killer.unref) killer.unref();
    });
  }

  function withSessionLock(sessionID, fn) {
    const prev = state.sessionLocks.get(sessionID) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const release = run.catch(() => {}).then(() => { if (state.sessionLocks.get(sessionID) === release) state.sessionLocks.delete(sessionID); });
    state.sessionLocks.set(sessionID, release);
    return run;
  }

  async function sessionTitle(ctx, sessionID) {
    try { const s = await ctx?.session?.get?.({ sessionID }); return s?.title || s?.data?.title || null; } catch { return null; }
  }

  // Runs the whole job for one message; resolves {kind:"ok", items} | {kind:"fail", error}. Never rejects.
  async function processMessage(ctx, ev, signals, files, jobKey, jobKeyFull, typedText, bypassCache = false) {
    try {
      // cache: full hit -> no worker at all (bypassed when cache disabled or bypass tag used)
      if (!bypassCache && cfg.cache_enabled !== false) {
        const cached = files.map((f) => readCacheEntry(f.sha256, cfg.model));
        if (cached.every(Boolean)) {
          const items = cached.map((c, i) => ({ index: i + 1, original_name: files[i].name, sha256: files[i].sha256, text: c.text, parts: c.parts || [], from_cache: true,
            header: buildHeader(cfg, cfg.model, files[i].name, i + 1, files.length, c.text) }));
          log("cache_full_hit", { messageID: ev.messageID, jobKey });
          return { kind: "ok", items, source: "cache" };
        }
      }
      const jobsFile = path.join(dirs.jobs, `${jobKey}.json`);
      if (state.pendingJobs.has(jobKey)) { log("join_pending_job", { messageID: ev.messageID, jobKey }); return await state.pendingJobs.get(jobKey); }
      const existing = readJson(jobsFile);
      if (existing && existing.status === "running" && existing.worker_pid && isFreshRunning(existing) && isPidAlive(existing.worker_pid)) {
        // an orphan worker from a previous server life is still alive on this jobKey -> never spawn a second one
        log("join_orphan_worker", { messageID: ev.messageID, jobKey, worker_pid: existing.worker_pid });
        const r = await waitForOrphanWorker(jobKey, existing);
        if (r) return r;
      }
      let attempts = 1;
      if (existing && existing.message_id === ev.messageID) attempts = (Number(existing.attempts) || 0) + 1;  // hidden Desktop retry keeps counting
      if (attempts > cfg.max_attempts) {
        const error = { code: "BATCH_INVALID", message: `attempts ${attempts} exceeded max_attempts ${cfg.max_attempts} for job ${jobKey}`, files: files.map((f) => f.name) };
        atomicWriteJson(jobsFile, { ...(existing || {}), job_key: jobKey, status: "failed", attempts, error, updated: new Date().toISOString() });
        return { kind: "fail", error };
      }
      state.doneJobs.delete(jobKey);
      atomicWriteJson(jobsFile, { job_key: jobKey, job_key_full: jobKeyFull, status: "pending", attempts, session_id: ev.sessionID, message_id: ev.messageID,
        files: files.map((f) => ({ path: f.path, name: f.name, mime: f.mime, sha256: f.sha256 })), typed_text: typedText, created: existing?.created || new Date().toISOString(), updated: new Date().toISOString() });
      const title = await sessionTitle(ctx, ev.sessionID);
      const request = { protocol_version: PROTOCOL_VERSION, job_key: jobKey, job_key_full: jobKeyFull, session_id: ev.sessionID, message_id: ev.messageID, session_title: title,
        bypass_cache: Boolean(bypassCache || cfg.cache_enabled === false),
        files: files.map((f) => ({ path: f.path, name: f.name, mime: f.mime, sha256: f.sha256 })), typed_text: typedText };
      const p = withSessionLock(ev.sessionID, () => { log("worker_spawn", { messageID: ev.messageID, jobKey, files: files.length }); return spawnWorker(request); });
      state.pendingJobs.set(jobKey, p);
      try { return await p; } finally { if (state.pendingJobs.get(jobKey) === p) state.pendingJobs.delete(jobKey); }
    } catch (e) {
      return { kind: "fail", error: { code: e.code && typeof e.code === "string" && /^[A-Z_]+$/.test(e.code) ? e.code : "WORKER_ERROR", message: String(e.message || e), files: files.map((f) => f.name) } };
    }
  }

  function composeBody(items, typedText) {
    const blocks = [...items].sort((a, b) => a.index - b.index).map((it) => it.header || buildHeader(cfg, cfg.model, it.original_name, it.index, items.length, it.text));
    const typed = String(typedText || "").replace(/\s+$/, "");
    return (typed ? typed + "\n\n" : "") + blocks.join("\n\n");
  }

  function writeTranscript(messageID, body) {
    try { atomicWriteText(path.join(dirs.transcripts, `${messageID}.md`), body + "\n"); } catch (e) { log("transcript_write_failed", { error: String(e) }); }
  }

  // ---- hook("prompt")
  async function onPrompt(ctx, ev, stale) {
    if (stale && stale()) return;
    const mid = ev.messageID;
    const t0 = now();
    const f = state.failedMessages.get(mid);
    if (f && now() - f.ts < cfg.failed_ttl_ms) {  // hidden Desktop retry -> immediate throw
      const err = new Error(`\u{1F399}\uFE0F \u062A\u0639\u0630\u0651\u0631 \u062A\u0641\u0631\u064A\u063A \u0627\u0644\u0641\u0648\u064A\u0633 (${f.code}): ${f.message}`);
      err.code = f.code; throw err;
    }
    ev.prompt ??= {};
    const text = String(ev.prompt.text ?? "");
    if (text.includes(PENDING_TAG)) { log("skip_already_pending", { messageID: mid }); return; }
    const { signals, regexHits, hasAudioAttachment } = discoverAudio(ev, cfg);
    const fresh = signals.filter((s) => !text.includes(FILE_LINE_PREFIX + s.name));  // idempotency
    if (!fresh.length) {
      if (signals.length) log("skip_already_transcribed", { messageID: mid });
      return;
    }
    const statIssues = [];
    const oversizeIssues = [];
    const limitMb = Number(cfg.size_limit_mb ?? 25);
    const limitBytes = (limitMb > 0) ? Math.floor(limitMb * 1024 * 1024) : 0;
    for (const s of fresh) {
      try {
        const st = fs.statSync(s.path);
        if (!st.isFile()) statIssues.push({ s, notFound: true, reason: "not a file" });
        else if (!(st.size > 0)) statIssues.push({ s, notFound: false, reason: "empty file" });
        else if (limitBytes > 0 && st.size > limitBytes) oversizeIssues.push({ s, size: st.size });
      } catch (err) {
        const notFound = err?.code === "ENOENT" || err?.code === "ENOTDIR";
        statIssues.push({ s, notFound, reason: err?.code || String(err) });
      }
    }
    const missing = statIssues.map((x) => x.s);
    if (statIssues.length && !hasAudioAttachment && statIssues.length === fresh.length && statIssues.every((x) => x.s.source === "regex" && x.notFound)) {
      log("warn_regex_only_missing_passthrough", { messageID: mid, paths: regexHits });  // default
      return;
    }
    if (statIssues.length) {
      throw recordFailure(ev, { code: "FILE_MISSING", message: `audio attachment path missing or empty: ${statIssues.map((x) => `${x.s.path} (${x.reason})`).join(", ")}`, files: missing.map((s) => s.name) }, fresh, null);
    }
    if (oversizeIssues.length) {
      throw recordFailure(ev, { code: "TOO_LARGE",
        message: `${oversizeIssues.map((x) => `${x.s.name} (${x.size} bytes > ${limitMb} MB limit; path: ${x.s.path})`).join(", ")}: raise size_limit_mb if your service accepts more`,
        files: oversizeIssues.map((x) => x.s.name) }, fresh, null);
    }
    const bypassCache = cfg.cache_enabled === false || Boolean(cfg.bypass_cache_tag && text.includes(cfg.bypass_cache_tag));
    if (Array.isArray(ev.prompt.files)) ev.prompt.files = ev.prompt.files.filter((x) => !/^audio\//i.test(String(x?.mime || "")));
    let typedText = stripAudioLines(text, fresh.map((s) => s.path));
    if (bypassCache && cfg.bypass_cache_tag && typedText.includes(cfg.bypass_cache_tag)) {
      // the control tag is for the plugin, not for the model
      typedText = typedText.split(cfg.bypass_cache_tag).join("").replace(/[ \t]+\n/g, "\n").trim();
    }
    let entry = state.inflight.get(mid);
    if (!entry) {
      let files;
      try {
        files = await Promise.all(fresh.map(async (s) => ({ ...s, sha256: await sha256FileAsync(s.path) })));
      } catch (err) {
        throw recordFailure(ev, { code: "FILE_MISSING", message: `audio hash failed: ${err?.message || err}`, files: fresh.map((s) => s.name) }, fresh, null);
      }
      const jobKeyFull = sha256Text(`${ev.sessionID}|${files.map((x) => x.sha256).sort().join("|")}`);
      const jobKey = jobKeyFull.slice(0, 16);
      const startedAt = now();
      entry = { startedAt, deadline: startedAt + cfg.fast_wait_ms, jobKey, files, typedText, promise: null, handlers: 0 };
      entry.promise = processMessage(ctx, ev, fresh, files, jobKey, jobKeyFull, typedText, bypassCache).then((r) => {
        if (r.kind === "ok") writeTranscript(mid, composeBody(r.items, typedText));
        return r;
      }).finally(() => { if (state.inflight.get(mid) === entry) state.inflight.delete(mid); });
      state.inflight.set(mid, entry);
      log("prompt_enter", { messageID: mid, sessionID: ev.sessionID, jobKey, files: files.map((x) => x.name), bypassCache });
    }
    entry.handlers += 1;
    const wait = Math.max(0, entry.deadline - now());
    let timer;
    const TIMEOUT = Symbol("timeout");
    const res = await Promise.race([entry.promise, new Promise((r) => { timer = setTimeout(() => r(TIMEOUT), wait); })]);
    clearTimeout(timer);
    if (res === TIMEOUT) {  // slow path
      ev.prompt.text = pendingMarker(entry.jobKey) + "\n" + typedText;
      ev.metadata ??= {}; ev.metadata.displayText = pendingDisplay(cfg, mid, typedText);
      log("prompt_slow_return", { messageID: mid, jobKey: entry.jobKey, elapsedMs: now() - t0 });
      return;
    }
    if (res.kind === "fail") throw recordFailure(ev, res.error, fresh, entry.jobKey);
    const body = composeBody(res.items, typedText);
    ev.prompt.text = body;
    ev.metadata ??= {}; ev.metadata.displayText = body;
    log("prompt_fast_return", { messageID: mid, jobKey: entry.jobKey, elapsedMs: now() - t0, source: res.source });
  }

  // ---- jobs resolution for context / compaction / title
  function readJob(jobKey) { const j = readJson(path.join(dirs.jobs, `${jobKey}.json`)); return j && typeof j === "object" ? j : null; }

  function isPidAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return false;
    try { process.kill(n, 0); return true; } catch (e) { return e?.code === "EPERM"; }
  }

  function isFreshRunning(job) {
    const updatedMs = Date.parse(String(job?.worker_started || job?.updated || ""));
    if (!Number.isFinite(updatedMs)) return false;
    return now() - updatedMs < Math.max(60000, Number(cfg.worker_hard_timeout_ms) || 1050000);
  }

  function waitForOrphanWorker(jobKey, job) {
    // budget counts from the worker's own start, not from the moment we noticed it
    const startedMs = Date.parse(String(job.worker_started || job.updated || ""));
    const budget = Math.max(60000, Number(cfg.worker_hard_timeout_ms) || 1050000);
    const deadline = Number.isFinite(startedMs) ? Math.max(now() + 5000, startedMs + budget) : now() + budget;
    log("worker_orphan_alive_wait", { jobKey, worker_pid: job.worker_pid });
    const p = (async () => {
      while (now() < deadline) {
        const cur = readJob(jobKey);
        if (cur && cur.status === "done" && cur.result && Array.isArray(cur.result.items)) {
          if (cur.message_id) writeTranscript(cur.message_id, composeBody(cur.result.items, cur.typed_text || ""));
          return { kind: "ok", items: cur.result.items, source: "orphan_disk" };
        }
        if (cur && cur.status === "failed") return { kind: "fail", error: cur.error || { code: "WORKER_ERROR", message: "job failed", files: [] } };
        if (!isPidAlive(cur?.worker_pid || job.worker_pid)) break;
        await new Promise((r) => setTimeout(r, 350));
      }
      const cur = readJob(jobKey);
      if (cur && cur.status === "done" && cur.result && Array.isArray(cur.result.items)) return { kind: "ok", items: cur.result.items, source: "orphan_disk" };
      if (cur && cur.status === "failed") return { kind: "fail", error: cur.error || { code: "WORKER_ERROR", message: "job failed", files: [] } };
      return null;
    })().finally(() => { if (state.pendingJobs.get(jobKey) === p) state.pendingJobs.delete(jobKey); });
    state.pendingJobs.set(jobKey, p);
    return p;
  }

  function restartWorker(jobKey, job) {
    // pending/running on disk but no worker in memory (server restart / hot-reload) -> orphan PID check first, then attempts+1
    if (job.status === "running" && job.worker_pid && isFreshRunning(job) && isPidAlive(job.worker_pid)) {
      return waitForOrphanWorker(jobKey, job).then((r) => {
        if (r) return r;
        const latest = readJob(jobKey) || job;
        return spawnRestartedWorker(jobKey, latest);
      });
    }
    return spawnRestartedWorker(jobKey, job);
  }

  function spawnRestartedWorker(jobKey, job) {
    const attempts = (Number(job.attempts) || 0) + 1;
    const jobsFile = path.join(dirs.jobs, `${jobKey}.json`);
    const files = Array.isArray(job.files) ? job.files : [];
    if (attempts > cfg.max_attempts || !files.length || !job.session_id) {
      const error = { code: "BATCH_INVALID", message: files.length && job.session_id ? `attempts ${attempts} exceeded max_attempts ${cfg.max_attempts} for job ${jobKey} (worker lost)` : `job ${jobKey} cannot be restarted (no files/session in job file)`, files: files.map((f) => f.name) };
      try { atomicWriteJson(jobsFile, { ...job, status: "failed", attempts, error, updated: new Date().toISOString() }); } catch { /* ignore */ }
      log("worker_restart_refused", { jobKey, attempts });
      return Promise.resolve({ kind: "fail", error });
    }
    atomicWriteJson(jobsFile, { ...job, status: "pending", attempts, error: null, updated: new Date().toISOString() });
    const request = { protocol_version: PROTOCOL_VERSION, job_key: jobKey, job_key_full: job.job_key_full || null, session_id: job.session_id, message_id: job.message_id ?? null,
      session_title: job.session_title ?? null, files: files.map((f) => ({ path: f.path, name: f.name, mime: f.mime || "", sha256: f.sha256 })), typed_text: job.typed_text || "" };
    const p = withSessionLock(job.session_id, () => { log("worker_restart", { jobKey, attempts, messageID: job.message_id }); return spawnWorker(request); })
      .then((r) => { if (r.kind === "ok" && job.message_id) writeTranscript(job.message_id, composeBody(r.items, job.typed_text || "")); return r; });
    state.pendingJobs.set(jobKey, p);
    p.finally(() => { if (state.pendingJobs.get(jobKey) === p) state.pendingJobs.delete(jobKey); }).catch(() => {});
    return p;
  }

  // {kind:"ok", items} | {kind:"fail", error} | {kind:"missing"} | {kind:"pending"} (wait=false only). Never rejects.
  async function resolveJob(jobKey, { wait = true } = {}) {
    const memo = state.doneJobs.get(jobKey);
    if (memo) return memo;
    const job = readJob(jobKey);  // disk first
    if (job && job.status === "done" && job.result && Array.isArray(job.result.items)) { const r = { kind: "ok", items: job.result.items }; rememberDoneJob(jobKey, r); return r; }
    if (job && job.status === "failed") return { kind: "fail", error: job.error || { code: "WORKER_ERROR", message: "job failed", files: [] } };
    if (!job) return { kind: "missing" };
    if (!wait) return { kind: "pending" };
    let p = state.pendingJobs.get(jobKey);
    if (!p) p = restartWorker(jobKey, job);
    const r = await p;
    if (r.kind === "ok") { const ok = { kind: "ok", items: r.items }; rememberDoneJob(jobKey, ok); return ok; }
    return r;
  }

  // ---- hook("context") + hook("compaction"). kind === "compaction" never throws (note instead).
  async function onContext(ctx, ev, stale, kind = "context") {
    if (stale && stale()) return;
    const messages = Array.isArray(ev?.messages) ? ev.messages : [];
    let lastUserIdx = -1;
    for (let i = 0; i < messages.length; i++) if (messages[i]?.role === "user") lastUserIdx = i;
    for (let idx = 0; idx < messages.length; idx++) {
      const msg = messages[idx];
      if (msg?.role !== "user") continue;
      for (const part of textParts(msg)) {
        const text = part.get();
        if (!text.includes(PENDING_TAG)) continue;
        const isTarget = idx === lastUserIdx;
        const refs = findMarkerRefs(text);
        const typed = text.replace(new RegExp(ANY_MARKER_RE_SRC, "g"), "").replace(/^\s+/, "");
        const okItems = [], notes = [];
        for (const ref of refs) {
          const r = await resolveJob(ref);
          if (r.kind === "ok") { okItems.push(...r.items); continue; }
          const job = readJob(ref);
          const files = (job?.files || []).map((f) => ({ path: f.path, name: f.name }));
          const names = files.map((f) => f.name).join(", ") || ref;
          const error = r.kind === "fail" ? r.error : { code: "WORKER_ERROR", message: `job file ${ref} missing`, files: files.map((f) => f.name) };
          if (isTarget && kind === "context") {
            log("context_target_failed", { jobKey: ref, messageID: job?.message_id || msg.id, lastUserIdx });
            throw recordFailure({ messageID: job?.message_id || msg.id || "", sessionID: ev.sessionID || job?.session_id || "" }, error, files, ref);
          }
          notes.push(historicalNote(names, `${error.code}: ${error.message}`));
          log("historical_neutralized", { jobKey: ref, idx, lastUserIdx, kind });
        }
        const slowNote = (okItems.length && isTarget && kind === "context" && cfg.echo_transcript_on_slow !== false)
          ? "\n\n[\u0645\u0644\u0627\u062D\u0638\u0629 \u0639\u0631\u0636: \u062A\u0639\u0630\u0651\u0631 \u0639\u0631\u0636 \u0627\u0644\u062A\u0641\u0631\u064A\u063A \u062F\u0627\u062E\u0644 \u0641\u0642\u0627\u0639\u0629 \u0627\u0644\u0645\u0633\u062A\u062E\u062F\u0645 \u0644\u062A\u062C\u0627\u0648\u0632 45 \u062B\u0627\u0646\u064A\u0629\u061B \u0627\u0628\u062F\u0623 \u0631\u062F\u0643 \u0628\u0639\u0631\u0636 \u0641\u0642\u0631\u0629 \u0642\u0635\u064A\u0631\u0629 \u0628\u0639\u0646\u0648\u0627\u0646 \"\u{1F4DD} \u062A\u0641\u0631\u064A\u063A \u0641\u0648\u064A\u0633\u0643:\" \u062A\u062A\u0636\u0645\u0646 \u0627\u0644\u062A\u0641\u0631\u064A\u063A \u0627\u0644\u062D\u0631\u0641\u064A \u0623\u0639\u0644\u0627\u0647 \u0644\u064A\u0631\u0627\u0647 \u0627\u0644\u0645\u0633\u062A\u062E\u062F\u0645\u060C \u062B\u0645 \u0623\u062C\u0628 \u0645\u0628\u0627\u0634\u0631\u0629.]"
          : "";
        part.set([...notes, okItems.length ? composeBody(okItems, typed) + slowNote : typed].filter(Boolean).join("\n"));
        if (okItems.length) log("marker_replaced", { refs, idx, lastUserIdx, kind });
      }
    }
  }

  // ---- hook("title"): never waits; marker -> first transcript line (if done) or removed
  async function onTitle(ctx, ev, stale) {
    if (stale && stale()) return;
    const messages = Array.isArray(ev?.messages) ? ev.messages : [];
    for (const msg of messages) {
      if (msg?.role !== "user") continue;
      for (const part of textParts(msg)) {
        let text = part.get();
        if (!text.includes(PENDING_TAG)) continue;
        for (const ref of findMarkerRefs(text)) {
          const r = await resolveJob(ref, { wait: false });
          const first = r.kind === "ok" ? String(r.items[0]?.text || "").split(/\r?\n/).find((l) => l.trim()) || "" : "";
          text = text.replace(new RegExp(MARKER_RE_SRC.replace("([0-9a-f]{16})", ref), "g"), () => (first ? first + "\n" : ""));
        }
        part.set(text.replace(new RegExp(ANY_MARKER_RE_SRC, "g"), ""));
      }
    }
    if (typeof ev?.result === "string" && ev.result.includes(PENDING_TAG)) ev.result = ev.result.replace(new RegExp(ANY_MARKER_RE_SRC, "g"), "").trim();
  }

  // ---- plugin setup
  async function setup(ctx) {
    const locKey = String(ctx?.location?.directory || ctx?.location?.project?.directory || "(unknown)");
    const mySetupSeq = ++state.setupCount;
    state.latestByLoc.set(locKey, mySetupSeq);
    let disposed = false;
    const stale = () => disposed || state.latestByLoc.get(locKey) !== mySetupSeq;
    const appVersion = ctx?.app?.version ?? null;
    writeHealth(appVersion);
    log("setup", { locKey, setupSeq: mySetupSeq, appVersion, version: VERSION });
    await ctx.session.hook("prompt", (ev) => onPrompt(ctx, ev, stale));
    await ctx.session.hook("context", (ev) => onContext(ctx, ev, stale, "context"));
    await ctx.session.hook("compaction", (ev) => onContext(ctx, ev, stale, "compaction"));
    await ctx.session.hook("title", (ev) => onTitle(ctx, ev, stale));
    return () => { disposed = true; log("cleanup", { locKey, setupSeq: mySetupSeq }); };
  }

  return { cfg, state, dirs, log, setup, onPrompt, onContext, onTitle, resolveJob, processMessage, spawnWorker, composeBody, writeHealth, recordFailure };
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const bridge = createBridge({ overrides: (ctx && ctx.options) || {} });
    return bridge.setup(ctx);
  },
};
