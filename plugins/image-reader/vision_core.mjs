// Core of the image-reader add-on. No OpenCode here, so it can be tested alone: the readers you choose are asked in parallel,
// replies are checked and cached by SHA-256, PDFs go through pdf_ocr_helper.py (text layer first, pictures only for scanned pages).
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Change this when the prompt changes, so older cached replies are not used.
export const PROMPT_VERSION = "strict-v3";

export const STRICT_TRANSCRIBE_RULE_AR =
  "انقل النص والعناصر المرئية حرفياً فقط، ولو في جزء غير واضح أو مطموس اكتب [غير مقروء] ولا تخمّن";

export const STRICT_SYSTEM_PROMPT = [
  "You are a strict visual transcription reader (OCR + inventory of visible elements).",
  `${STRICT_TRANSCRIBE_RULE_AR}.`,
  "Copy every visible text exactly as written: same language, spelling, digits, punctuation and line order. Do not translate, summarize, correct or complete anything.",
  "Return plain text or simple markdown only. Never wrap output in UI or XML layout tags (such as box, badge, row, or heading markup).",
  "List visible non-text elements (tables, buttons, icons, stamps, signatures, charts) briefly and literally.",
  "If any part is unclear, blurred, cut off or hidden, write [غير مقروء] in its place. Never guess and never add information that is not visible.",
].join("\n");

// Some local bridges turn the picture into the text "[image omitted]" and pass it separately. This explains the marker to the model.
export const BRIDGE_IMAGE_NOTE =
  "الصورة مرفقة مع الرسالة دي (ممكن توصلك كرابط صورة في أول الرسالة): افتح الرابط وافحص الصورة واقرأها دلوقتي. " +
  "أي علامة زي [image omitted] هي مجرد مكان تقني للصورة المرفقة، مش معناها إن الصورة مش موجودة. " +
  "The image is attached to this message (possibly as an image link at the top): open and inspect it now. " +
  "A literal [image omitted] marker is only a technical placeholder for that attached image.";

const list = (v) => [v].flat().map((x) => String(x || "").trim()).filter(Boolean);

/**
 * Turns "options.readers" into what the chain uses. One reader:
 *   { "id": "a", "url": "https://host/v1/chat/completions", "models": ["vision-model"], "apiKeyEnv": "MY_KEY",
 *     "backup": false, "systemRole": true, "stream": false, "imageNote": false, "pauseMs": [0, 0], "timeoutMs": 120000 }
 * The key itself is never written in a settings file: apiKeyEnv is the name of an environment variable.
 */
export function readersFromOptions(readers, env = process.env) {
  return (Array.isArray(readers) ? readers : []).map((r, i) => {
    const models = list(r?.models ?? r?.model);
    if (!/^https?:\/\//.test(String(r?.url || "")) || models.length === 0) return null;
    const id = String(r.id || `reader-${i + 1}`).trim().toLowerCase();
    const key = r.apiKeyEnv ? String(env[r.apiKeyEnv] || "").trim() : "";
    return Object.freeze({
      id, name: String(r.name || id), port: null, primary: r.backup !== true, url: String(r.url), models,
      sendSystemRole: r.systemRole !== false, bridgeImageNote: r.imageNote === true, stream: r.stream === true,
      auth: key ? `Bearer ${key}` : null, minIntervalMs: Array.isArray(r.pauseMs) ? r.pauseMs : [0, 0],
      timeoutMs: Number(r.timeoutMs) > 0 ? Number(r.timeoutMs) : 120000,
    });
  }).filter(Boolean);
}

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_PDF_BYTES = 200 * 1024 * 1024;
export const DEFAULT_NEGATIVE_TTL_MS = 90_000;
export const DEFAULT_PDF_DPI = 170;
export const DEFAULT_PAGE_FORMAT = "png";
export const MAX_PDF_PAGES = 10;
export const HELPER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "pdf_ocr_helper.py");
export const DEFAULT_PYTHON =
  process.env.VISION_PDF_PYTHON || (process.platform === "win32" ? "python" : "python3");

export function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function normalizeMime(mime) {
  const m = String(mime || "").toLowerCase().split(";")[0].trim();
  return m === "image/jpg" ? "image/jpeg" : m;
}

export function sniffMime(buf) {
  if (!buf || buf.length < 4) return "";
  if (buf[0] === 0x89 && buf.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (buf.toString("latin1", 0, 2) === "BM") return "image/bmp";
  const pdfAt = buf.indexOf("%PDF-");
  if (pdfAt >= 0 && pdfAt < 1024) return "application/pdf";
  return "";
}

/** Pre-flight: the path exists, is a regular non-empty file within the size limit, and its bytes are an allowed type. */
export function preflightFile(filePath, { kinds = ["image", "pdf"], baseDir = process.cwd() } = {}) {
  const raw = String(filePath || "").trim();
  if (!raw) return { ok: false, error: "path_required", message: "A file path is required." };
  const abs = path.resolve(baseDir, raw);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return { ok: false, error: "file_not_found", message: `File not found: ${abs}` };
  }
  if (!st.isFile()) return { ok: false, error: "not_a_file", message: `Not a regular file: ${abs}` };
  if (st.size <= 0) return { ok: false, error: "empty_file", message: `File is empty (0 bytes): ${abs}` };
  const head = Buffer.alloc(Math.min(1024, st.size));
  const fd = fs.openSync(abs, "r");
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const mime = sniffMime(head);
  const kind = mime === "application/pdf" ? "pdf" : mime.startsWith("image/") ? "image" : "";
  if (!kind || !kinds.includes(kind)) {
    return { ok: false, error: "unsupported_type", message: `Unsupported file type for ${abs} (allowed: ${kinds.join(", ")}).` };
  }
  const limit = kind === "pdf" ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
  if (st.size > limit) return { ok: false, error: "file_too_large", message: `${abs} is ${st.size} bytes (limit ${limit}).` };
  return { ok: true, path: abs, size: st.size, mime, kind };
}

const PREAMBLE_RE = /^(?:i(?:'ll| will)|let me|سأقوم|هقوم|دعني)\s+(?:download|fetch|retrieve|inspect|check|open|read|view|بتنزيل|بفتح|بقراءة|افتح|اقرأ)\b[^.!?:]*[.!]?$/i;
const CANT_SEE_RE = new RegExp(
  [
    "\\bi\\s+(?:can(?:'|no)?t|cannot|am\\s+unable\\s+to|am\\s+not\\s+able\\s+to)\\s+(?:see|view|access|open|read)\\s+(?:the\\s+|any\\s+|this\\s+)?(?:image|attachment|file|picture|screenshot)",
    "\\bno\\s+(?:image|attachment|file)\\s+(?:was\\s+|has\\s+been\\s+)?(?:provided|attached|uploaded|shared)",
    "لا\\s+(?:أستطيع|استطيع|يمكنني)\\s+(?:رؤية|فتح|عرض|قراءة)\\s+(?:ال)?(?:صورة|صوره|مرفق|ملف)",
    "لم\\s+يتم\\s+(?:إرفاق|ارفاق|رفع)\\s+(?:أي\\s+|اي\\s+)?(?:صورة|صوره|ملف)",
    // Narrow to attachment/image subjects so honest notes like "رقم الصفحة غير ظاهر" on covers are never rejected.
    "(?:ال)?(?:صورة|صوره|مرفق|ملف|لقطة|لقطه)\\s+غير\\s+ظاهر(?:ة|ه)?",
    "(?:لا|مش)\\s+(?:تظهر|يظهر|ظاهر[ةه]?|أرى|ارى|شايف)\\s+(?:لي\\s+|لدي\\s+|عندي\\s+)?(?:أي\\s+|اي\\s+)?(?:ال)?(?:صورة|صوره|مرفق)",
    "(?:يرجى|برجاء|من\\s+فضلك|رجاء[ًا]?)\\s+(?:إعادة\\s+|اعادة\\s+)?(?:إرفاق|ارفاق|رفع|إرسال|ارسال)",
    "\\bplease\\s+(?:re-?)?(?:attach|upload|send|share|provide)\\b",
    "\\bthe\\s+(?:image|picture|screenshot|attachment)\\s+(?:is\\s+not|isn't|was\\s+not|wasn't)\\s+(?:visible|attached|included|shown|available)",
    "\\bi\\s+(?:don't|do\\s+not)\\s+see\\s+(?:an?|the|any)\\s+(?:image|picture|attachment|screenshot)",
  ].join("|"),
  "i",
);
// The bridge placeholder itself in the reply means the model never saw the image, whatever the reply length.
const IMAGE_OMITTED_RE = /\[\s*image\s+omitted\s*\]/i;

// Strips layout tags some models add (<box>, <title>, <badge>, <row>, <text>) while keeping inner text verbatim.
const UI_WRAPPER_TAG_RE = /<\/?(?:box|title|badge|row|text)(?:\s[^>]*)?>/gi;
export function cleanVisionText(text) {
  return String(text || "")
    .replace(UI_WRAPPER_TAG_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Some bridges echo the first ~64 chars of the user prompt ("اقرأ الصورة المرفقة ...").
const PROMPT_ECHO_RE = /^اقرأ\s+الصورة\s+المرفقة(?:\s|$)/;

/** Rejects empty replies, "I will download/open it" preambles, "[image omitted]" echoes, prompt-echoes and short "I can't see it" claims. */
export function isInvalidVisionReply(text) {
  const s = String(text || "").trim();
  if (!s) return true;
  if (IMAGE_OMITTED_RE.test(s)) return true;
  if (s.length < 160 && !s.includes("\n") && PROMPT_ECHO_RE.test(s)) return true;
  if (s.length < 160 && !s.includes("\n") && PREAMBLE_RE.test(s)) return true;
  if (s.length < 600 && CANT_SEE_RE.test(s)) return true;
  return false;
}

export function buildPromptText(filename, question) {
  const label = filename || "image";
  const q = String(question || "").trim();
  const base = `اقرأ الصورة المرفقة (${label}) وانقل كل النص والعناصر المرئية فيها حرفياً.`;
  return q ? `${base}\nسؤال محدد (أجب عنه من المرئي في الصورة فقط، ولو مش ظاهر قول [غير مقروء]): ${q}` : base;
}

/** With sendSystemRole=false the rules are merged into the single user message, for bridges that refuse a system message. */
export function buildProviderMessages(provider, promptText, dataUri) {
  const image = { type: "image_url", image_url: { url: dataUri } };
  if (provider.sendSystemRole) {
    const sysNoSandbox =
      `${STRICT_SYSTEM_PROMPT}\nNever call bash/python/execute/read_file/list_skills/sandbox tools — read the attached image directly only.`;
    return [
      { role: "system", content: sysNoSandbox },
      { role: "user", content: [{ type: "text", text: promptText }, image] },
    ];
  }
  const note = provider.bridgeImageNote ? `${BRIDGE_IMAGE_NOTE}\n\n` : "";
  return [{ role: "user", content: [{ type: "text", text: `${note}${STRICT_SYSTEM_PROMPT}\n\n${promptText}` }, image] }];
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).join("");
  }
  return "";
}

/** Parses a non-stream JSON completion or an SSE stream into { text, finishReason }. */
export async function parseChatResponse(resp) {
  const body = await resp.text();
  const ctype = String(resp.headers?.get?.("content-type") || "").toLowerCase();
  if (ctype.includes("event-stream") || /^\s*data:/.test(body)) {
    const chunks = [];
    let finishReason = null;
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const obj = JSON.parse(payload);
        if (obj?.error) throw new Error(String(obj.error?.message || obj.error));
        const choice = obj?.choices?.[0];
        const delta = choice?.delta?.content ?? choice?.message?.content;
        const piece = contentToText(delta);
        if (piece) chunks.push(piece);
        if (choice?.finish_reason) finishReason = choice.finish_reason;
      } catch (err) {
        if (err instanceof SyntaxError) continue;
        throw err;
      }
    }
    return { text: chunks.join("").trim(), finishReason };
  }
  let obj;
  try {
    obj = JSON.parse(body);
  } catch {
    throw new Error(`non-JSON response: ${body.slice(0, 160)}`);
  }
  if (obj?.error) throw new Error(String(obj.error?.message || obj.error).slice(0, 240));
  const choice = obj?.choices?.[0];
  return { text: contentToText(choice?.message?.content).trim(), finishReason: choice?.finish_reason ?? null };
}

export class VisionChainError extends Error {
  constructor(attempts) {
    super(`All vision sources failed: ${attempts.map((a) => `${a.provider}/${a.model}: ${a.error}`).join(" | ")}`);
    this.name = "VisionChainError";
    this.attempts = attempts;
  }
}

/**
 * The chain. opts: providers, fetchImpl, sleep, now, random, log, cacheDir, negativeTtlMs.
 * analyzeImage({ buffer, mime, filename, question, force }) -> { text, provider, model, cached, sha256 }.
 */
export function createVisionChain(opts = {}) {
  const providers = opts.providers || [];
  const fetchImpl = opts.fetchImpl || ((...a) => globalThis.fetch(...a));
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || (() => Date.now());
  const random = opts.random || Math.random;
  const log = opts.log || (() => {});
  const cacheDir = opts.cacheDir || null;
  const negativeTtlMs = opts.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
  const lastCallAt = new Map();
  const negative = new Map();
  const inflight = new Map();
  const stats = { httpCalls: 0, cacheHits: 0, calls: [] };

  function cacheFile(key) {
    return cacheDir ? path.join(cacheDir, `${key}.json`) : null;
  }

  function readCache(key) {
    const f = cacheFile(key);
    if (!f) return null;
    try {
      const data = JSON.parse(fs.readFileSync(f, "utf8"));
      if (data && typeof data.text === "string" && !isInvalidVisionReply(data.text)) return data;
    } catch { /* miss */ }
    return null;
  }

  function writeCache(key, payload) {
    const f = cacheFile(key);
    if (!f) return;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const tmp = `${f}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
      fs.writeFileSync(tmp, JSON.stringify({ ...payload, updatedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, f);
    } catch { /* non-fatal */ }
  }

  async function respectRateLimit(p) {
    const [lo, hi] = p.minIntervalMs || [0, 0];
    if (!(hi > 0)) return;
    const last = lastCallAt.get(p.id);
    if (last === undefined) return;
    const gap = lo + Math.floor(random() * (hi - lo + 1));
    const wait = last + gap - now();
    if (wait > 0) await sleep(wait);
  }

  async function callOnce(p, model, promptText, dataUri) {
    const headers = { "Content-Type": "application/json" };
    if (p.auth) headers.Authorization = p.auth;
    const body = JSON.stringify({ model, stream: Boolean(p.stream), messages: buildProviderMessages(p, promptText, dataUri) });
    stats.httpCalls += 1;
    stats.calls.push({ provider: p.id, model });
    const resp = await fetchImpl(p.url, { method: "POST", headers, body, signal: AbortSignal.timeout(p.timeoutMs) });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }
    return parseChatResponse(resp);
  }

  async function runProvider(p, { buffer, mime, filename, question, sha, key, force = false }) {
    const provKey = sha256Hex(Buffer.from(`${key}|${p.id}`, "utf8"));
    if (!force) {
      const cached = readCache(provKey);
      if (cached) {
        stats.cacheHits += 1;
        log("vision_cache_hit", { provider: cached.provider, filename, key: provKey.slice(0, 12) });
        return {
          ok: true,
          result: {
            text: cleanVisionText(cached.text),
            provider: cached.provider,
            providerName: cached.providerName || p.name,
            port: p.port,
            model: cached.model,
            sha256: sha,
            mime,
            filename,
            cached: true,
          },
          attempts: [],
        };
      }
    }
    const dataUri = `data:${mime};base64,${buffer.toString("base64")}`;
    const promptText = buildPromptText(filename, question);
    const attempts = [];
    for (const model of p.models) {
      try {
        await respectRateLimit(p);
        let res;
        try {
          res = await callOnce(p, model, promptText, dataUri);
        } finally {
          lastCallAt.set(p.id, now());
        }
        if (res.finishReason === "length") throw new Error("incomplete reply (finish_reason=length)");
        if (isInvalidVisionReply(res.text)) throw new Error(`invalid/empty reply: ${String(res.text).slice(0, 100)}`);
        const cleaned = cleanVisionText(res.text);
        if (isInvalidVisionReply(cleaned)) throw new Error(`invalid/empty reply after cleanup`);
        const out = { text: cleaned, provider: p.id, providerName: p.name, port: p.port, model, sha256: sha, mime, filename };
        writeCache(provKey, { ...out, question: String(question || "").trim(), promptVersion: PROMPT_VERSION });
        log("vision_ok", { provider: p.id, model, filename, chars: cleaned.length, key: provKey.slice(0, 12) });
        return { ok: true, result: { ...out, cached: false }, attempts };
      } catch (err) {
        const msg = String(err?.name === "TimeoutError" ? `timeout after ${p.timeoutMs}ms` : err?.message || err);
        attempts.push({ provider: p.id, model, error: msg.slice(0, 240) });
        log("vision_fallback", { provider: p.id, model, filename, error: msg.slice(0, 240) });
      }
    }
    return { ok: false, result: null, attempts };
  }

  async function runChain(key, { buffer, mime, filename, question, sha }) {
    const dataUri = `data:${mime};base64,${buffer.toString("base64")}`;
    const promptText = buildPromptText(filename, question);
    const attempts = [];
    for (const p of providers) {
      for (const model of p.models) {
        try {
          await respectRateLimit(p);
          let res;
          try {
            res = await callOnce(p, model, promptText, dataUri);
          } finally {
            lastCallAt.set(p.id, now());
          }
          if (res.finishReason === "length") throw new Error("incomplete reply (finish_reason=length)");
          if (isInvalidVisionReply(res.text)) throw new Error(`invalid/empty reply: ${String(res.text).slice(0, 100)}`);
          const cleaned = cleanVisionText(res.text);
          if (isInvalidVisionReply(cleaned)) throw new Error(`invalid/empty reply after cleanup`);
          const out = { text: cleaned, provider: p.id, providerName: p.name, port: p.port, model, sha256: sha, mime, filename };
          writeCache(key, { ...out, question: String(question || "").trim(), promptVersion: PROMPT_VERSION });
          log("vision_ok", { provider: p.id, model, filename, chars: cleaned.length, key: key.slice(0, 12) });
          return { ...out, cached: false };
        } catch (err) {
          const msg = String(err?.name === "TimeoutError" ? `timeout after ${p.timeoutMs}ms` : err?.message || err);
          attempts.push({ provider: p.id, model, error: msg.slice(0, 240) });
          log("vision_fallback", { provider: p.id, model, filename, error: msg.slice(0, 240) });
        }
      }
    }
    throw new VisionChainError(attempts);
  }

  function validateInput(buffer, mime, question) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("empty image buffer");
    const realMime = sniffMime(buffer) || normalizeMime(mime);
    if (!realMime.startsWith("image/")) throw new Error(`not an image (${realMime || "unknown type"})`);
    const sha = sha256Hex(buffer);
    const key = sha256Hex(Buffer.from(`${sha}|${realMime}|${PROMPT_VERSION}|${String(question || "").trim()}`, "utf8"));
    return { realMime, sha, key };
  }

  async function analyzeImage({ buffer, mime, filename = "image", question = "", force = false } = {}) {
    const { realMime, sha, key } = validateInput(buffer, mime, question);
    const cached = readCache(key);
    if (cached) {
      stats.cacheHits += 1;
      log("vision_cache_hit", { provider: cached.provider, filename, key: key.slice(0, 12) });
      return {
        text: cleanVisionText(cached.text),
        provider: cached.provider,
        providerName: cached.providerName,
        port: cached.port,
        model: cached.model,
        sha256: sha,
        cached: true,
      };
    }
    const neg = negative.get(key);
    if (!force && neg && neg.until > now()) throw new VisionChainError(neg.attempts);
    if (inflight.has(key)) return inflight.get(key);
    const job = runChain(key, { buffer, mime: realMime, filename, question, sha })
      .catch((err) => {
        if (err instanceof VisionChainError) negative.set(key, { until: now() + negativeTtlMs, attempts: err.attempts });
        throw err;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  }

  /**
   * Dual-parallel vision read (all readers without "backup" at the same time; backups only when fewer than two answered).
   * Pass a reader id as targetProvider to query a single provider explicitly.
   */
  async function analyzeImageDual({ buffer, mime, filename = "image", question = "", force = false, targetProvider = "dual" } = {}) {
    const { realMime, sha, key } = validateInput(buffer, mime, question);
    const mode = String(targetProvider || "dual").trim().toLowerCase() || "dual";
    if (mode !== "dual") {
      const target = providers.find((p) => p.id === mode);
      if (!target) throw new Error(`unknown vision provider: ${mode}`);
      const out = await runProvider(target, { buffer, mime: realMime, filename, question, sha, key, force });
      if (!out.ok) throw new VisionChainError(out.attempts);
      return {
        mode: "single",
        sha256: sha,
        readings: [out.result],
        failures: out.attempts,
        cached: out.result.cached,
      };
    }

    const negKey = `dual:${key}`;
    const neg = negative.get(negKey);
    if (!force && neg && neg.until > now()) throw new VisionChainError(neg.attempts);
    if (inflight.has(negKey)) return inflight.get(negKey);

    const job = (async () => {
      const primaries = providers.filter((p) => p.primary !== false);
      const fallbacks = providers.filter((p) => p.primary === false);
      const activePrimaries = primaries.length > 0 ? primaries : providers;
      const activeFallbacks = primaries.length > 0 ? fallbacks : [];

      const settled = await Promise.allSettled(
        activePrimaries.map((p) => runProvider(p, { buffer, mime: realMime, filename, question, sha, key, force })),
      );

      const readings = [];
      const failures = [];
      for (const s of settled) {
        if (s.status === "fulfilled") {
          if (s.value.ok) readings.push(s.value.result);
          failures.push(...s.value.attempts);
        } else {
          failures.push({ provider: "unknown", model: "unknown", error: String(s.reason?.message || s.reason).slice(0, 240) });
        }
      }

      if (readings.length < 2 && activeFallbacks.length > 0) {
        for (const fb of activeFallbacks) {
          const fbOut = await runProvider(fb, { buffer, mime: realMime, filename, question, sha, key, force });
          if (fbOut.ok) readings.push(fbOut.result);
          failures.push(...fbOut.attempts);
          if (readings.length >= 2) break;
        }
      }

      if (readings.length === 0) {
        throw new VisionChainError(failures);
      }

      log("vision_dual_done", {
        filename,
        okCount: readings.length,
        providers: readings.map((r) => `${r.provider}/${r.model}`),
        failCount: failures.length,
      });

      return {
        mode: "dual",
        sha256: sha,
        readings,
        failures,
        cached: readings.every((r) => r.cached),
      };
    })()
      .catch((err) => {
        if (err instanceof VisionChainError) negative.set(negKey, { until: now() + negativeTtlMs, attempts: err.attempts });
        throw err;
      })
      .finally(() => inflight.delete(negKey));

    inflight.set(negKey, job);
    return job;
  }

  return { analyzeImage, analyzeImageDual, stats };
}

// ------------------------------------------------------------------ PDF

export function isValidPageSpec(spec) {
  const s = String(spec ?? "").trim();
  return s === "" || s.toLowerCase() === "all" || /^\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(s);
}

/** Spawns pdf_ocr_helper.py and returns its JSON (throws Error with .code on a handled helper error). */
export function runPdfHelper({
  pdfPath, pages = "", dpi = DEFAULT_PDF_DPI, format = DEFAULT_PAGE_FORMAT, outDir, python = DEFAULT_PYTHON,
  helperPath = HELPER_PATH, timeoutMs = 180000, spawnImpl = spawn,
} = {}) {
  return new Promise((resolve, reject) => {
    const args = ["-I", "-B", "-X", "utf8", helperPath, "--pdf", pdfPath, "--pages", String(pages || ""),
      "--dpi", String(dpi), "--format", format, "--max-pages", String(MAX_PDF_PAGES)];
    if (outDir) args.push("--out-dir", outDir);
    const child = spawnImpl(python, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(Object.assign(new Error(`pdf helper timed out after ${timeoutMs}ms`), { code: "helper_timeout" }));
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`pdf helper failed to start: ${err.message}`), { code: "helper_spawn_failed" }));
    });
    child.on("close", () => {
      clearTimeout(timer);
      const last = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "";
      let parsed = null;
      try { parsed = JSON.parse(last); } catch { /* handled below */ }
      if (!parsed) {
        reject(Object.assign(new Error(`pdf helper returned no JSON: ${(stderr || stdout).slice(-300)}`), { code: "helper_bad_output" }));
      } else if (!parsed.ok) {
        reject(Object.assign(new Error(parsed.message || parsed.error), { code: parsed.error }));
      } else {
        resolve(parsed);
      }
    });
  });
}

/**
 * Hybrid PDF read: digital pages come straight from the helper's text layer (no vision call),
 * scanned pages go through chain.analyzeImage (per-page SHA-256 cache). A whole-document cache keyed by
 * pdf sha + page spec + dpi avoids re-spawning the helper on every context turn.
 */
export async function readPdfHybrid({
  pdfPath, pages = "", dpi = DEFAULT_PDF_DPI, chain, helper = runPdfHelper, docCacheDir = null,
  pageOutDir = null, label = null, pdfSha = null, format = DEFAULT_PAGE_FORMAT,
} = {}) {
  const name = label || path.basename(pdfPath);
  const sha = pdfSha || sha256Hex(fs.readFileSync(pdfPath));
  const docKey = sha256Hex(Buffer.from(`${sha}|${String(pages || "").trim()}|${dpi}|${format}|${PROMPT_VERSION}`, "utf8"));
  const docFile = docCacheDir ? path.join(docCacheDir, `${docKey}.json`) : null;
  if (docFile) {
    try {
      const cached = JSON.parse(fs.readFileSync(docFile, "utf8"));
      if (cached?.ok && Array.isArray(cached.pages)) return { ...cached, cached: true };
    } catch { /* miss */ }
  }
  const res = await helper({ pdfPath, pages, dpi, format, outDir: pageOutDir });
  const outPages = [];
  let visionCalls = 0;
  let failures = 0;
  for (const pg of res.pages) {
    if (pg.mode === "digital") {
      outPages.push({ page: pg.page, mode: "digital", source: "text-layer", text: pg.text });
      continue;
    }
    try {
      const buf = fs.readFileSync(pg.image_path);
      if (typeof chain.analyzeImageDual === "function") {
        const d = await chain.analyzeImageDual({ buffer: buf, filename: `${name} — صفحة ${pg.page}` });
        if (!d.cached) visionCalls += d.readings.filter((x) => !x.cached).length;
        const pageText = d.readings.length >= 2
          ? [
              `[وصل ${d.readings.length} ردود أونلاين بالتوازي لهذه الصفحة — قارن بينهما واذكر أي اختلاف بصدق ولا تخمّن]:`,
              ...d.readings.map((x, i) => `--- قراءة (${i + 1}): ${x.providerName || x.provider} (${x.model}${x.cached ? " — كاش" : ""}) ---\n${x.text}`),
              ...(d.failures.length ? [`[تعذّر]: ${d.failures.map((f) => `${f.provider}/${f.model}: ${f.error}`).join(" | ")}`] : []),
            ].join("\n\n")
          : [
              ...(d.failures.length ? [`[نجح مزود واحد فقط وتعذّر الآخر: ${d.failures.map((f) => `${f.provider}/${f.model}: ${f.error}`).join(" | ")}]`] : []),
              d.readings[0].text,
            ].join("\n\n");
        const srcLabel = d.readings.map((x) => `${x.provider}/${x.model}`).join(" + ");
        outPages.push({
          page: pg.page,
          mode: "image",
          source: srcLabel,
          cached: d.cached,
          readings: d.readings,
          failures: d.failures,
          text: pageText,
        });
      } else {
        const r = await chain.analyzeImage({ buffer: buf, filename: `${name} — صفحة ${pg.page}` });
        if (!r.cached) visionCalls += 1;
        outPages.push({ page: pg.page, mode: "image", source: `${r.provider}/${r.model}`, cached: r.cached, text: r.text });
      }
    } catch (err) {
      failures += 1;
      outPages.push({ page: pg.page, mode: "image", source: "error", error: String(err?.message || err).slice(0, 300),
        text: `[تعذّر قراءة الصفحة ${pg.page} عبر سلسلة الرؤية — لا تخمّن محتواها]` });
    }
  }
  const combinedText = outPages
    .map((p) => `--- صفحة ${p.page} (${p.mode === "digital" ? "نص رقمي" : `رؤية: ${p.source}`}) ---\n${p.text}`)
    .join("\n\n");
  const out = {
    ok: true, pdf: res.pdf, pdf_sha256: sha, total_pages: res.total_pages, dpi: res.dpi,
    truncated: res.truncated, next_range: res.next_range,
    digital_pages: res.digital_pages, image_pages: res.image_pages,
    vision_calls: visionCalls, failed_pages: failures, pages: outPages, combinedText,
  };
  if (docFile && failures === 0) {
    try {
      fs.mkdirSync(docCacheDir, { recursive: true });
      fs.writeFileSync(docFile, JSON.stringify(out) + "\n", "utf8");
    } catch { /* non-fatal */ }
  }
  return { ...out, cached: false };
}
