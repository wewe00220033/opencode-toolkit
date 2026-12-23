// OpenCode Server Plugin: image-reader. Lets text-only models work with pictures and PDFs: every image is read by the
// vision models you name in "options.readers", and the text-only model gets the exact transcription instead of the picture.
// Tools: vision_inspect (an image on disk) and pdf_ocr_read (a PDF on disk, 10 pages per call at most).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_PDF_PAGES,
  createVisionChain,
  isValidPageSpec,
  normalizeMime,
  preflightFile,
  readPdfHybrid,
  readersFromOptions,
  sha256Hex,
  sniffMime,
} from "./vision_core.mjs";

export const PLUGIN_ID = "image-reader";
const HOME_DIR = path.join(os.homedir(), ".config", "opencode");
const MAX_LOG_BYTES = 1024 * 1024;
let CHAIN_LABEL = "";

function logFilePath() {
  return process.env.IMAGE_READER_LOG || path.join(HOME_DIR, "image_reader.log");
}

export function logEvent(event, data = {}) {
  try {
    const file = logFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_LOG_BYTES) {
        try { fs.unlinkSync(`${file}.1`); } catch { /* ignore */ }
        fs.renameSync(file, `${file}.1`);
      }
    } catch { /* no log yet */ }
    fs.appendFileSync(
      file,
      JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...data }) + "\n",
      "utf8",
    );
  } catch { /* non-fatal */ }
}

export function cacheDir() {
  return process.env.IMAGE_READER_CACHE || path.join(HOME_DIR, "image-reader-cache");
}

function isSupportedMedia(mime) {
  const m = normalizeMime(mime);
  return m.startsWith("image/") || m === "application/pdf";
}

function parseUriPayload(uri, fallbackMime = "image/png") {
  const raw = String(uri || "").trim();
  if (raw.startsWith("data:")) {
    const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/is.exec(raw);
    if (!m) return null;
    const mime = normalizeMime(m[1] || fallbackMime);
    const base64 = (m[2] || "").replace(/\s+/g, "");
    return base64 && isSupportedMedia(mime) ? { mime, base64 } : null;
  }
  if (raw.startsWith("file://")) {
    try {
      const localPath = fileURLToPath(raw);
      const mime = normalizeMime(fallbackMime);
      if (!isSupportedMedia(mime)) return null;
      const buf = fs.readFileSync(localPath);
      return { mime, base64: buf.toString("base64"), filename: path.basename(localPath) };
    } catch { /* ignore */ }
  }
  return null;
}

function extractMediaSource(media) {
  if (!media || typeof media !== "object") return null;
  const mime = normalizeMime(media.mediaType || media.mime || "image/png");
  if (!isSupportedMedia(mime)) return null;
  const src = media.source;
  if (!src || typeof src !== "object") return null;
  if (src.type === "base64" && typeof src.data === "string" && src.data.length > 0) return { mime, base64: src.data };
  if (src.type === "bytes" && src.data) {
    const buf = Buffer.isBuffer(src.data) ? src.data : Buffer.from(src.data);
    return { mime, base64: buf.toString("base64") };
  }
  if (src.type === "url" && typeof src.url === "string") return parseUriPayload(src.url, mime);
  return null;
}

function cloneWithContent(msg, content) {
  return Object.assign(Object.create(Object.getPrototypeOf(msg)), msg, { content });
}

/** Default PDF reader: stores attached PDF bytes once (by sha) and runs the hybrid path on the first 10 pages. */
function makePdfReader(chain) {
  return async (buffer, label) => {
    const sha = sha256Hex(buffer);
    const inbox = path.join(cacheDir(), "pdf_inbox");
    fs.mkdirSync(inbox, { recursive: true });
    const pdfPath = path.join(inbox, `${sha}.pdf`);
    if (!fs.existsSync(pdfPath)) fs.writeFileSync(pdfPath, buffer);
    return readPdfHybrid({
      pdfPath, pages: "", chain, pdfSha: sha, label,
      docCacheDir: path.join(cacheDir(), "pdf_docs"), pageOutDir: path.join(cacheDir(), "pdf_pages"),
    });
  };
}

function formatReadingHeader(r, idx) {
  const portPart = r.port ? `:${r.port} / ` : "";
  const cachePart = r.cached ? " — من الكاش" : "";
  return `--- الرد (${idx}): ${r.providerName || r.provider} (${portPart}${r.model}${cachePart}) ---`;
}

export function formatDualImageResult(label, dual) {
  const readings = Array.isArray(dual?.readings) ? dual.readings : [];
  const failures = Array.isArray(dual?.failures) ? dual.failures : [];
  if (readings.length === 0) return formatFailure(label, new Error("لا توجد قراءات ناجحة"));
  if (dual?.mode === "single") {
    const r = readings[0];
    return `🖼️ [قراءة بصرية أونلاين عبر ${r.providerName || r.provider} (${r.port ? `:${r.port} / ` : ""}${r.model})${r.cached ? " — من الكاش" : ""} — ${label}]:\n${r.text}`;
  }
  const failBlock = failures.length
    ? `\n\n--- مزودات تعذّرت ---\n${failures.map((f) => `- ${f.provider}/${f.model}: ${f.error}`).join("\n")}`
    : "";
  if (readings.length >= 2) {
    const body = readings.map((r, i) => `${formatReadingHeader(r, i + 1)}\n${r.text}`).join("\n\n");
    return [
      `🖼️ [قراءة بصرية مزدوجة أونلاين بالتوازي — ${label}: وصل ${readings.length} ردود مستقلة]:`,
      "⚠️ تعليمات للموديل: هذه قراءة أونلاين (ليست OCR أوفلاين). وصلك ردّان مستقلان لنفس الصورة:",
      "- قارن بين الردين بدقة؛ ما اتفقا عليه اعتمده بثقة.",
      "- أي كلمة أو رقم أو تاريخ اختلفا فيه أو وُسم بـ [غير مقروء]: اذكر الاختلاف بوضوح ولا تخمّن ولا تعلن مطابقة «بالملي».",
      "",
      body,
    ].join("\n") + failBlock;
  }
  const only = readings[0];
  return [
    `🖼️ [قراءة بصرية أونلاين — ${label}: نجح مزود واحد فقط وتعذّر التحقق المزدوج]:`,
    "⚠️ تعليمات للموديل: هذه قراءة أونلاين (ليست OCR أوفلاين). تعذّر المزود الآخر فوصلك رد واحد فقط — اعتمده بحذر، ووضّح للمستخدم أن التحقق المزدوج لم يكتمل مع سبب الفشل باختصار، ولا تخمّن أي كلمة [غير مقروء].",
    "",
    `${formatReadingHeader(only, 1)}\n${only.text}`,
  ].join("\n") + failBlock;
}

export function formatImageResult(label, r) {
  if (Array.isArray(r?.readings)) return formatDualImageResult(label, r);
  return `🖼️ [قراءة بصرية أونلاين عبر ${r.providerName || r.provider} (${r.model})${r.cached ? " — من الكاش" : ""} — ${label}]:\n${r.text}`;
}

export function formatPdfResult(label, r) {
  const more = r.truncated
    ? ` — اتقرت أول ${MAX_PDF_PAGES} صفحات بس من ${r.total_pages}؛ لباقي الصفحات استخدم أداة pdf_ocr_read بـ pages="${r.next_range}"`
    : "";
  return (
    `📄 [قراءة PDF هجينة تلقائية — ${label}: ${r.digital_pages.length} صفحة نص رقمي، ${r.image_pages.length} صفحة عبر الرؤية` +
    `${r.failed_pages ? `، ${r.failed_pages} صفحة تعذّرت` : ""}${more}]:\n${r.combinedText}`
  );
}

export function formatFailure(label, err) {
  return `⚠️ [تعذّر تحليل المرفق (${label}) عبر سلسلة الرؤية (${CHAIN_LABEL}): ${err?.message || err}. لا تخمّن محتوى الملف.]`;
}

export function createVisionRouter(deps = {}) {
  const chain = deps.chain || createVisionChain({ providers: deps.readers || [], cacheDir: path.join(cacheDir(), "images"), log: logEvent });
  const readPdf = deps.readPdf || makePdfReader(chain);

  async function safeAnalyze(mime, base64, filename) {
    const buffer = Buffer.from(base64, "base64");
    const realMime = sniffMime(buffer) || normalizeMime(mime);
    const label = filename || (realMime === "application/pdf" ? "document.pdf" : "image.png");
    try {
      if (realMime === "application/pdf") return formatPdfResult(label, await readPdf(buffer, label));
      if (typeof chain.analyzeImageDual === "function") {
        return formatDualImageResult(label, await chain.analyzeImageDual({ buffer, mime: realMime, filename: label }));
      }
      return formatImageResult(label, await chain.analyzeImage({ buffer, mime: realMime, filename: label }));
    } catch (err) {
      logEvent("vision_error", { filename: label, mime: realMime, error: String(err?.message || err).slice(0, 400) });
      return formatFailure(label, err);
    }
  }

  async function transformContext(ev) {
    const messages = Array.isArray(ev?.messages) ? ev.messages : null;
    if (!messages || messages.length === 0) return;
    const outMessages = [];
    let anyChanged = false;

    for (const msg of messages) {
      if (!msg || !Array.isArray(msg.content)) {
        outMessages.push(msg);
        continue;
      }
      if (msg.role === "user") {
        let msgChanged = false;
        const nextContent = [];
        for (const part of msg.content) {
          if (part && part.type === "media") {
            const extracted = extractMediaSource(part.media);
            if (extracted) {
              const name = part.filename || extracted.filename || (extracted.mime === "application/pdf" ? "attachment.pdf" : "image.png");
              nextContent.push({ type: "text", text: await safeAnalyze(extracted.mime, extracted.base64, name) });
              msgChanged = true;
              continue;
            }
          }
          nextContent.push(part);
        }
        if (msgChanged) {
          anyChanged = true;
          outMessages.push(cloneWithContent(msg, nextContent));
        } else {
          outMessages.push(msg);
        }
        continue;
      }
      if (msg.role === "tool") {
        let msgChanged = false;
        const nextContent = [];
        for (const part of msg.content) {
          if (part && part.type === "tool-result" && part.result && part.result.type === "content" && Array.isArray(part.result.value)) {
            let partChanged = false;
            const nextVal = [];
            for (const item of part.result.value) {
              if (item && item.type === "file" && isSupportedMedia(item.mime)) {
                const parsed = parseUriPayload(item.uri, item.mime);
                if (parsed) {
                  const name = item.name || parsed.filename || (parsed.mime === "application/pdf" ? "document.pdf" : "image.png");
                  nextVal.push({ type: "text", text: await safeAnalyze(parsed.mime, parsed.base64, name) });
                  partChanged = true;
                  continue;
                }
              }
              nextVal.push(item);
            }
            if (partChanged) {
              msgChanged = true;
              nextContent.push({ ...part, result: { ...part.result, value: nextVal } });
              continue;
            }
          }
          nextContent.push(part);
        }
        if (msgChanged) {
          anyChanged = true;
          outMessages.push(cloneWithContent(msg, nextContent));
        } else {
          outMessages.push(msg);
        }
        continue;
      }
      outMessages.push(msg);
    }
    if (anyChanged) ev.messages = outMessages;
  }

  return { transformContext, chain, readPdf };
}

/** Tool bodies, exported so tests can call them without an OpenCode ctx. */
export function createToolHandlers({ chain, readerIds = [], pdfReader = readPdfHybrid, baseDir = () => process.cwd() } = {}) {
  async function visionInspect(rawInput) {
    const input = rawInput && typeof rawInput === "object" ? rawInput : {};
    const pre = preflightFile(input.path, { kinds: ["image"], baseDir: baseDir() });
    if (!pre.ok) return { content: `vision_inspect: ${pre.message}`, output: { ok: false, error: pre.error, message: pre.message } };
    const rawProvider = String(input.provider || "dual").trim().toLowerCase() || "dual";
    if (!["dual", ...readerIds].includes(rawProvider)) {
      return {
        content: `vision_inspect: invalid provider "${rawProvider}" (use ${["dual", ...readerIds].join(", ")}).`,
        output: { ok: false, error: "bad_provider" },
      };
    }
    try {
      if (typeof chain.analyzeImageDual === "function") {
        const d = await chain.analyzeImageDual({
          buffer: fs.readFileSync(pre.path), mime: pre.mime, filename: path.basename(pre.path),
          question: String(input.question || ""), force: true, targetProvider: rawProvider,
        });
        const first = d.readings[0];
        const formatted = formatDualImageResult(path.basename(pre.path), d);
        logEvent("tool_vision_inspect", {
          path: pre.path,
          mode: d.mode,
          providers: d.readings.map((x) => `${x.provider}/${x.model}`),
          failCount: d.failures.length,
          cached: d.cached,
        });
        return {
          content: formatted,
          output: {
            ok: true,
            mode: d.mode,
            path: pre.path,
            count: d.readings.length,
            provider: first.provider,
            model: first.model,
            cached: d.cached,
            sha256: d.sha256,
            readings: d.readings,
            failures: d.failures,
            text: formatted,
          },
        };
      }
      const r = await chain.analyzeImage({
        buffer: fs.readFileSync(pre.path), mime: pre.mime, filename: path.basename(pre.path),
        question: String(input.question || ""), force: true,
      });
      logEvent("tool_vision_inspect", { path: pre.path, provider: r.provider, cached: r.cached });
      return {
        content: formatImageResult(path.basename(pre.path), r),
        output: { ok: true, path: pre.path, provider: r.provider, model: r.model, cached: r.cached, sha256: r.sha256, text: r.text },
      };
    } catch (err) {
      return { content: formatFailure(path.basename(pre.path), err), output: { ok: false, error: "vision_chain_failed", attempts: err?.attempts || [], message: String(err?.message || err) } };
    }
  }

  async function pdfOcrRead(rawInput) {
    const input = rawInput && typeof rawInput === "object" ? rawInput : {};
    const pages = String(input.pages ?? "").trim();
    if (!isValidPageSpec(pages)) {
      return { content: `pdf_ocr_read: invalid pages "${pages}" (use e.g. "1-5", "120-122" or "3,7-9").`, output: { ok: false, error: "bad_page_range" } };
    }
    const pre = preflightFile(input.path, { kinds: ["pdf"], baseDir: baseDir() });
    if (!pre.ok) return { content: `pdf_ocr_read: ${pre.message}`, output: { ok: false, error: pre.error, message: pre.message } };
    const dpi = Number.isInteger(input.dpi) ? Math.max(150, Math.min(200, input.dpi)) : undefined;
    try {
      const r = await pdfReader({
        pdfPath: pre.path, pages, dpi, chain, label: path.basename(pre.path),
        docCacheDir: path.join(cacheDir(), "pdf_docs"), pageOutDir: path.join(cacheDir(), "pdf_pages"),
      });
      logEvent("tool_pdf_ocr_read", { path: pre.path, pages, digital: r.digital_pages.length, image: r.image_pages.length, failed: r.failed_pages });
      const { combinedText, ...meta } = r;
      return { content: formatPdfResult(path.basename(pre.path), r), output: { ...meta, text: combinedText } };
    } catch (err) {
      return { content: `pdf_ocr_read: ${err?.message || err}`, output: { ok: false, error: err?.code || "pdf_read_failed", message: String(err?.message || err) } };
    }
  }

  return { visionInspect, pdfOcrRead };
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    let disposed = false;
    const readers = readersFromOptions(ctx.options?.readers);
    const providers = [ctx.options?.providers].flat().map((p) => String(p || "").trim()).filter(Boolean);
    if (readers.length === 0) return logEvent("no_readers_set", { hint: "options.readers" });
    const readerIds = readers.map((r) => r.id);
    CHAIN_LABEL = readers.map((r) => `${r.name}${r.primary ? "" : " (backup)"}`).join(" + ");
    const router = createVisionRouter({ readers });
    const handler = async (ev) => {
      if (disposed) return;
      await router.transformContext(ev);
    };
    if (typeof ctx?.session?.hook === "function") {
      for (const providerID of providers) {
        await ctx.session.hook("context", handler, { providerID });
        await ctx.session.hook("compaction", handler, { providerID });
      }
    }

    let toolsRegistration = null;
    if (typeof ctx?.tool?.transform === "function") {
      const tools = createToolHandlers({ chain: router.chain, readerIds, baseDir: () => ctx?.location?.directory || process.cwd() });
      const chainText = CHAIN_LABEL;
      toolsRegistration = await ctx.tool.transform((editor) => {
        editor.namespace({
          name: "vision",
          description: `Image reading through ${chainText}. Unclear parts come back as [غير مقروء] (unreadable).`,
        });
        editor.add({
          name: "inspect",
          options: { namespace: "vision", codemode: false },
          description:
            `Read an image file on disk (png, jpg, gif, webp, bmp) through ${chainText}. ` +
            "By default the primary readers are asked at the same time and every reading comes back. Compare them, say where they differ, " +
            "and never call a word or number certain when the readings disagree or it is marked [غير مقروء] (unreadable).",
          input: {
            type: "object",
            properties: {
              path: { type: "string", description: "Absolute (or workspace-relative) path of the image file on disk." },
              question: { type: "string", description: "Optional specific question about the image, answered only from what is visible." },
              provider: {
                type: "string",
                enum: ["dual", ...readerIds],
                description: "Default \"dual\" asks the primary readers together. Name one reader to ask it alone.",
              },
            },
            required: ["path"],
            additionalProperties: false,
          },
          output: { type: "object", additionalProperties: true },
          execute: async (rawInput) => tools.visionInspect(rawInput),
        });

        editor.namespace({ name: "pdf", description: "Hybrid PDF reading: text layer first, vision models only for scanned pages." });
        editor.add({
          name: "ocr_read",
          options: { namespace: "pdf", codemode: false },
          description:
            "Read a PDF file on disk (digital or scanned) for a page range, max 10 pages per call (e.g. \"1-5\", \"120-122\", \"3,7-9\"; " +
            "empty = first 10 pages). Digital pages come straight from the text layer; scanned pages are rendered (150-200 DPI) and sent " +
            `through ${chainText}. When truncated, call again with next_range.`,
          input: {
            type: "object",
            properties: {
              path: { type: "string", description: "Absolute (or workspace-relative) path of the local PDF." },
              pages: { type: "string", description: "Page range, 1-based, max 10 pages per call. Empty = first 10 pages." },
              dpi: { type: "integer", minimum: 150, maximum: 200, description: "Render DPI for scanned pages (default 170)." },
            },
            required: ["path"],
            additionalProperties: false,
          },
          output: { type: "object", additionalProperties: true },
          execute: async (rawInput) => tools.pdfOcrRead(rawInput),
        });
      });
    }

    logEvent("plugin_setup", { providers, tools: Boolean(toolsRegistration), appVersion: ctx?.app?.version ?? null });
    return {
      dispose() {
        disposed = true;
        toolsRegistration?.dispose?.();
      },
    };
  },
};
