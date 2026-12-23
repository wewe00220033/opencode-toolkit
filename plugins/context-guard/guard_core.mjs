import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "universal-context-guard";
export const PLUGIN_BUILD_ID = "v6.7-2026-12-22";
export const PIN_MARKER = "[UNIVERSAL_CONTEXT_GUARD_PIN]";
export const PRUNED_PREFIX = "[pruned:";
export const TRUNCATED_PREFIX = "[truncated ";
export const DEFAULT_FALLBACK_INPUT_TOKENS = 48_000;
export const DEFAULT_UNKNOWN_SAFE_RESERVE = 8_192;

const PROTECTED_FILENAMES = new Set([
  "tasks.md",
  "00_الفهرس_والحالة.md",
  "02_ملف_القرارات.md",
]);

const READ_TOOLS = new Set([
  "read",
  "view_file",
  "read_file",
]);

const MUTATION_TOOLS = new Set([
  "write",
  "edit",
  "apply_patch",
  "patch",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
]);

const IMAGE_DATA_URI_RE = /data:(?:image|audio|video|application\/(?:pdf|octet-stream))(?:\/[A-Za-z0-9.+-]+)?;base64,[A-Za-z0-9+/=]{256,}/g;
const BINARY_ATTACHMENT_SIGNAL_RE = /data:(?:image|audio|video|application\/(?:pdf|octet-stream))(?:\/[A-Za-z0-9.+-]+)?;base64,[A-Za-z0-9+/=]{256,}/;
const ESTIMATED_IMAGE_TOKENS = 1200;

export function estimateTextTokens(text) {
  if (typeof text !== "string" || !text) return 0;
  // Prevent base64 image/PDF blobs from inflating token estimates by 100x and triggering fake compaction!
  let imageCount = 0;
  const cleaned = text.includes(";base64,")
    ? text.replace(IMAGE_DATA_URI_RE, () => {
        imageCount += 1;
        return " ";
      })
    : text;
  let nonAscii = 0;
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned.charCodeAt(i) > 127) nonAscii++;
  }
  const ascii = cleaned.length - nonAscii;
  return imageCount * ESTIMATED_IMAGE_TOKENS + Math.ceil(nonAscii / 2.0 + ascii / 3.5);
}

function extractBinaryOrMediaSignal(item) {
  if (!item || typeof item !== "object") return null;
  if (item.type === "image" || item.type === "image_url" || item.image_url) {
    const candidate = item.uri || item.url || item.image_url?.url || (typeof item.image_url === "string" ? item.image_url : "");
    if (typeof candidate === "string" && BINARY_ATTACHMENT_SIGNAL_RE.test(candidate)) return candidate;
    return "data:image/png;base64," + "A".repeat(260);
  }
  if (item.type === "file" || item.type === "binary" || item.type === "pdf") {
    const candidate = item.uri || item.url || item.data;
    if (typeof candidate === "string" && BINARY_ATTACHMENT_SIGNAL_RE.test(candidate)) return candidate;
    if (typeof item.data === "string" && item.data.length >= 256) return "data:application/pdf;base64," + item.data;
    if (typeof item.uri === "string" && item.uri.startsWith("data:")) return "data:application/pdf;base64," + "A".repeat(260);
  }
  return null;
}

export function extractPartTextForEstimate(part) {
  if (!part) return "";
  if (typeof part === "string") return part;
  const mediaSignal = extractBinaryOrMediaSignal(part);
  if (mediaSignal !== null) return mediaSignal;
  if (typeof part.text === "string") return part.text;
  if (typeof part.result === "string") return part.result;
  if (part.result && typeof part.result === "object") {
    if (typeof part.result.value === "string") return part.result.value;
    if (Array.isArray(part.result.value)) {
      return part.result.value.map((v) => extractPartTextForEstimate(v) || JSON.stringify(v || "")).join("\n");
    }
    return JSON.stringify(part.result);
  }
  if (typeof part.output === "string") return part.output;
  if (part.output && typeof part.output === "object") {
    if (typeof part.output.value === "string") return part.output.value;
    if (typeof part.output.text === "string") return part.output.text;
    return JSON.stringify(part.output);
  }
  if (part.args || part.input) return JSON.stringify(part.args || part.input);
  return "";
}

export function estimateSystemEntryTokens(entry) {
  if (typeof entry === "string") return estimateTextTokens(entry);
  if (entry && typeof entry.text === "string") return estimateTextTokens(entry.text);
  if (entry) return estimateTextTokens(JSON.stringify(entry));
  return 0;
}

export function estimateContextTokens(ev) {
  let total = 0;
  if (Array.isArray(ev?.system)) {
    for (const s of ev.system) total += estimateSystemEntryTokens(s) + 8;
  }
  const messages = Array.isArray(ev?.messages) ? ev.messages : [];
  for (const msg of messages) {
    total += 16;
    if (typeof msg?.content === "string") {
      total += estimateTextTokens(msg.content);
    } else if (Array.isArray(msg?.content)) {
      for (const p of msg.content) {
        total += estimateTextTokens(extractPartTextForEstimate(p)) + 6;
      }
    } else if (typeof msg?.text === "string") {
      total += estimateTextTokens(msg.text);
    }
  }
  return total;
}

export function normalizeCanonicalPath(p) {
  if (typeof p !== "string") return "";
  const trimmed = p.trim();
  if (!trimmed) return "";
  return trimmed.replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
}

export function shortDisplayTarget(target, fallback = "tool output") {
  if (!target || typeof target !== "string") return fallback;
  const norm = target.replace(/\\/g, "/");
  const parts = norm.split("/").filter(Boolean);
  if (parts.length <= 2) return norm;
  return parts.slice(-2).join("/");
}

export function isProtectedPath(canonPath) {
  if (!canonPath) return false;
  const base = canonPath.split("/").pop() || "";
  return PROTECTED_FILENAMES.has(base);
}

export function isProtectedMeta(meta) {
  if (!meta) return false;
  if (Array.isArray(meta.canonPaths) && meta.canonPaths.some(isProtectedPath)) return true;
  return isProtectedPath(meta.canonPath);
}

export function readOpenCodeConfigCached(cacheObj, configPath = path.join(os.homedir(), ".config", "opencode", "opencode.json")) {
  try {
    const st = fs.statSync(configPath);
    if (cacheObj && cacheObj.mtimeMs === st.mtimeMs && cacheObj.cfg) {
      return cacheObj.cfg;
    }
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (cacheObj) {
      cacheObj.mtimeMs = st.mtimeMs;
      cacheObj.cfg = cfg;
    }
    return cfg;
  } catch {
    return cacheObj?.cfg || null;
  }
}

export function computeInputLimitFromModelObj(limitObj) {
  if (!limitObj || typeof limitObj !== "object") return 0;
  const input = Number(limitObj.input);
  if (Number.isFinite(input) && input > 1000) return Math.floor(input);
  const ctx = Number(limitObj.context);
  if (Number.isFinite(ctx) && ctx > 1000) {
    const rawOut = Number(limitObj.output);
    const outReserve = Number.isFinite(rawOut) && rawOut > 0
      ? Math.min(rawOut, Math.floor(ctx * 0.25))
      : Math.min(DEFAULT_UNKNOWN_SAFE_RESERVE, Math.floor(ctx * 0.25));
    return Math.max(4000, Math.floor(ctx - outReserve));
  }
  return 0;
}

export function resolveInputLimitTokens(ev, opencodeCfg = null) {
  const fromEv = computeInputLimitFromModelObj(ev?.model?.limit);
  if (fromEv > 0) return fromEv;

  const pid = ev?.model?.providerID || ev?.providerID || "";
  const mid = ev?.model?.id || ev?.modelID || "";
  const providers = opencodeCfg?.provider;
  if (providers && typeof providers === "object") {
    const candidates = [];
    if (pid && providers[pid]?.models?.[mid]) candidates.push(providers[pid].models[mid]);
    if (mid) {
      for (const pval of Object.values(providers)) {
        if (pval?.models?.[mid]) candidates.push(pval.models[mid]);
      }
    }
    for (const m of candidates) {
      const lim = computeInputLimitFromModelObj(m?.limit);
      if (lim > 0) return lim;
    }
  }
  return DEFAULT_FALLBACK_INPUT_TOKENS;
}

// OpenCode 2.6.6 sends tool parts as { id, name }; the AI SDK shape is { toolCallId, toolName }.
function toolPartId(part) {
  return String(part?.toolCallId || part?.callID || part?.id || "");
}

function toolPartName(part) {
  return String(part?.toolName || part?.name || part?.tool || "").toLowerCase();
}

function getToolCallMeta(part) {
  if (!part || (part.type !== "tool-call" && part.type !== "tool")) return null;
  const callId = toolPartId(part);
  const toolName = toolPartName(part);
  let args = part.args ?? part.input ?? part.state?.input ?? null;
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  if (!args || typeof args !== "object") args = {};

  const rawPaths = [];
  const pushPath = (val) => {
    if (typeof val === "string" && val.trim()) rawPaths.push(val.trim());
  };
  for (const key of ["filePath", "path", "TargetFile", "AbsolutePath", "file", "filename", "list_dir"]) {
    pushPath(args[key]);
  }
  for (const arrKey of ["files", "paths", "grep_paths"]) {
    if (Array.isArray(args[arrKey])) {
      for (const f of args[arrKey]) {
        if (typeof f === "string") pushPath(f);
        else if (f && typeof f.path === "string") pushPath(f.path);
      }
    }
  }
  for (const mutKey of ["edits", "writes"]) {
    if (Array.isArray(args[mutKey])) {
      for (const item of args[mutKey]) {
        if (item && typeof item.path === "string") pushPath(item.path);
      }
    }
  }
  const canonPaths = [...new Set(rawPaths.map(normalizeCanonicalPath).filter(Boolean))];
  const primaryPath = rawPaths[0] || "";
  const canonPath = canonPaths[0] || "";
  const start = args.offset ?? args.StartLine ?? args.startLine ?? args.start ?? "";
  const end = args.limit ?? args.EndLine ?? args.endLine ?? args.end ?? "";
  const rangeKey = `${start}:${end}`;

  const isRead = READ_TOOLS.has(toolName) || toolName.endsWith("_read");
  const isMutation = MUTATION_TOOLS.has(toolName) || toolName.endsWith("_apply");
  const grepSig = typeof args.grep === "string" ? args.grep : "";
  const listSig = typeof args.list_dir === "string" ? normalizeCanonicalPath(args.list_dir) : "";
  const dedupKey = canonPaths.length > 0
    ? `${[...canonPaths].sort().join(",")}|${rangeKey}|${grepSig}|${listSig}`
    : "";
  const targetDesc = primaryPath || args.pattern || args.command || args.query || toolName || "output";
  return {
    callId,
    toolName: toolName || "tool",
    canonPath,
    canonPaths,
    dedupKey,
    rangeKey,
    isRead,
    isMutation,
    targetDesc: String(targetDesc),
    webSource: String(args.url || args.query || ""),
  };
}

function readToolResultText(part) {
  if (!part || part.type !== "tool-result") return null;
  if (typeof part.result === "string") {
    return {
      text: part.result,
      isError: Boolean(part.isError),
      setText: (stub) => { part.result = stub; },
    };
  }
  if (part.result && typeof part.result === "object") {
    if (part.result.type === "text" && typeof part.result.value === "string") {
      return {
        text: part.result.value,
        isError: Boolean(part.isError || part.result.isError),
        setText: (stub) => { part.result = { ...part.result, value: stub }; },
      };
    }
    if (part.result.type === "content" && Array.isArray(part.result.value) && part.result.value.length > 0) {
      const onlyText = part.result.value.every((item) => item && item.type === "text" && typeof item.text === "string");
      if (onlyText) {
        const joined = part.result.value.map((item) => item.text).join("\n");
        return {
          text: joined,
          isError: Boolean(part.isError || part.result.isError),
          setText: (stub) => { part.result = { ...part.result, value: [{ type: "text", text: stub }] }; },
        };
      }
      const hasBinary = part.result.value.some((item) => extractBinaryOrMediaSignal(item) !== null);
      if (hasBinary) {
        const joined = part.result.value
          .map((item) => (item && item.type === "text" && typeof item.text === "string" ? item.text : (extractBinaryOrMediaSignal(item) || JSON.stringify(item || ""))))
          .join("\n");
        return {
          text: joined,
          isError: Boolean(part.isError || part.result.isError),
          setText: (stub) => { part.result = { ...part.result, value: [{ type: "text", text: stub }] }; },
        };
      }
    }
    if (typeof part.result.output === "string") {
      return {
        text: part.result.output,
        isError: Boolean(part.isError || part.result.isError),
        setText: (stub) => { part.result = { ...part.result, output: stub }; },
      };
    }
  }
  if (typeof part.output === "string") {
    return {
      text: part.output,
      isError: Boolean(part.isError),
      setText: (stub) => { part.output = stub; },
    };
  }
  if (part.output && typeof part.output === "object" && typeof part.output.value === "string") {
    return {
      text: part.output.value,
      isError: Boolean(part.isError || part.output.isError),
      setText: (stub) => { part.output = { ...part.output, value: stub }; },
    };
  }
  if (part.output && typeof part.output === "object" && typeof part.output.text === "string") {
    return {
      text: part.output.text,
      isError: Boolean(part.isError || part.output.isError),
      setText: (stub) => { part.output = { ...part.output, text: stub }; },
    };
  }
  return null;
}

function looksLikeErrorOutput(text, explicitFlag) {
  if (explicitFlag) return true;
  if (!text) return false;
  if (/^\s*Traceback \(most recent call last\)/m.test(text)) return true;
  if (/Exit code[: ]+[1-9]/i.test(text)) return true;
  if (/"ok"\s*:\s*false\b/i.test(text)) return true;
  if (/^(?:Error|FAIL|AssertionError):/m.test(text)) return true;
  return false;
}

const WEB_FETCH_TOOL_RE = /^(?:.*_)?web_?fetch$/;
const WEB_SEARCH_TOOL_RE = /^(?:.*_)?web_?search$/;
export const WEB_OUTPUT_MAX_CHARS = 12_000;
export const WEB_FETCH_OLDER_MAX_CHARS = 4_000;

function buildWebExcerpt(text, { toolName, source, isFetch, maxChars }) {
  const hint = /full output saved to/i.test(text.slice(-600))
    ? "the last line names the file with the full output; read it with offset/limit"
    : isFetch
      ? "fetch a narrower URL or section if a needed part is missing"
      : "use a narrower query or webfetch one result if a needed part is missing";
  const src = String(source || "unknown").replace(/\s+/g, " ").slice(0, 300);
  const header = `${TRUNCATED_PREFIX}${toolName} (${text.length} chars), head + tail only; ${hint}]\n[source: ${src}]`;
  const room = maxChars - header.length - 60;
  const headLen = Math.floor(room * 0.7);
  const tailLen = room - headLen;
  // Do not cut an emoji in half: a lone surrogate is not valid UTF-8 and providers reject it.
  const head = text.slice(0, headLen).replace(/[\uD800-\uDBFF]$/, "");
  const tail = text.slice(-tailLen).replace(/^[\uDC00-\uDFFF]/, "");
  return `${header}\n${head}\n\n... [omitted ${text.length - head.length - tail.length} chars] ...\n\n${tail}`;
}

// web pages filled worker contexts with 180K+ chars before the ratio-based stages below started. This runs on
// every request at any context size: the newest webfetch step and all websearch outputs keep up to 12K chars each, older
// webfetch outputs up to 4K. Like the other stages it changes only the outgoing request, never the stored session.
export function capWebToolOutputs(messages) {
  const calls = new Map();
  const found = [];
  let newestFetchStep = -1;
  messages.forEach((m, i) => {
    if (!Array.isArray(m?.content)) return;
    for (const p of m.content) {
      if (m.role === "assistant") {
        const meta = getToolCallMeta(p);
        if (meta?.callId) calls.set(meta.callId, { toolName: meta.toolName, source: meta.webSource, step: i });
      } else if (m.role === "tool" && p?.type === "tool-result") {
        const call = calls.get(toolPartId(p));
        const toolName = toolPartName(p) || call?.toolName || "";
        const isFetch = WEB_FETCH_TOOL_RE.test(toolName);
        if (!isFetch && !WEB_SEARCH_TOOL_RE.test(toolName)) continue;
        const step = call?.step ?? i;
        if (isFetch) newestFetchStep = Math.max(newestFetchStep, step);
        found.push({ part: p, toolName, isFetch, step, source: call?.source });
      }
    }
  });
  let capped = 0;
  for (const { part, toolName, isFetch, step, source } of found) {
    // A fetched image or PDF is not text; cutting it would corrupt it.
    if (Array.isArray(part.result?.value) && part.result.value.some((v) => extractBinaryOrMediaSignal(v) !== null)) continue;
    const accessor = readToolResultText(part);
    const maxChars = isFetch && step < newestFetchStep ? WEB_FETCH_OLDER_MAX_CHARS : WEB_OUTPUT_MAX_CHARS;
    if (!accessor || accessor.text.length <= maxChars) continue;
    accessor.setText(buildWebExcerpt(accessor.text, { toolName, source, isFetch, maxChars }));
    capped += 1;
  }
  return capped;
}

export function pruneContextMessages(ev, options = {}) {
  const limitTokens = Math.max(4000, Number(options.limitTokens || DEFAULT_FALLBACK_INPUT_TOKENS));
  const isLargeWindow = limitTokens >= 64_000;
  const dedupThresholdRatio = options.dedupThresholdRatio ?? 0.35;
  const startThresholdRatio = options.startThresholdRatio ?? (isLargeWindow ? 0.65 : 0.50);
  const targetRatio = options.targetRatio ?? 0.40;
  const protectedTailCount = options.protectedTailCount ?? (isLargeWindow ? 5 : 3);

  if (!ev || !Array.isArray(ev.messages) || ev.messages.length === 0) {
    return { changed: false, beforeTokens: 0, afterTokens: 0, limitTokens, dedupCount: 0, prunedCount: 0, overProtectedBudget: false };
  }

  // Validate known ModelMessage structure before mutating (fail open on unknown shapes)
  const messages = ev.messages;
  const hasKnownShape = messages.some(
    (m) => m && typeof m === "object" && typeof m.role === "string" && (Array.isArray(m.content) || typeof m.content === "string"),
  );
  if (!hasKnownShape) {
    return { changed: false, beforeTokens: 0, afterTokens: 0, limitTokens, dedupCount: 0, prunedCount: 0, overProtectedBudget: false };
  }

  const beforeTokens = estimateContextTokens(ev);
  const dedupThreshold = Math.floor(limitTokens * dedupThresholdRatio);
  const startThreshold = Math.floor(limitTokens * startThresholdRatio);
  const targetTokens = Math.floor(limitTokens * targetRatio);

  // Counted in prunedCount too, so the existing log line shows it.
  const webCapCount = capWebToolOutputs(messages);
  const workingTokens = webCapCount > 0 ? estimateContextTokens(ev) : beforeTokens;

  if (workingTokens <= dedupThreshold) {
    return { changed: webCapCount > 0, beforeTokens, afterTokens: workingTokens, limitTokens, dedupCount: 0, prunedCount: webCapCount, webCapCount, overProtectedBudget: false };
  }

  // Track last 3 tool messages + all tool-call metadata (no turn-wide bypass that defeats single-turn multi-tool pruning)
  const toolIndices = [];
  const callMetaById = new Map();
  const resultIds = new Set();

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === "tool") {
      toolIndices.push(i);
      if (Array.isArray(m.content)) {
        for (const p of m.content) {
          const id = toolPartId(p);
          if (id) resultIds.add(id);
        }
      }
    }
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content) {
        const meta = getToolCallMeta(p);
        if (meta && meta.callId) {
          callMetaById.set(meta.callId, { ...meta, callMsgIndex: i });
        }
      }
    }
  }

  const protectedToolIdxSet = new Set(toolIndices.slice(-protectedTailCount));

  // Build chronological entries for every tool-result part and every mutation event
  const entries = [];
  const mutations = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content) {
        const meta = getToolCallMeta(p);
        if (meta && meta.isMutation) {
          for (const cp of meta.canonPaths) {
            mutations.push({ msgIdx: i, canonPath: cp });
          }
        }
      }
    }
    if (m?.role !== "tool" || !Array.isArray(m.content)) continue;
    for (let j = 0; j < m.content.length; j++) {
      const p = m.content[j];
      const accessor = readToolResultText(p);
      if (!accessor) continue;
      const callId = toolPartId(p);
      const meta = callMetaById.get(callId) || {
        callId,
        toolName: toolPartName(p) || "tool",
        canonPath: "",
        canonPaths: [],
        dedupKey: "",
        rangeKey: ":",
        isRead: false,
        isMutation: false,
        targetDesc: toolPartName(p) || "tool output",
      };
      const isAlreadyPruned = accessor.text.startsWith(PRUNED_PREFIX);
      const inProtectedWindow = protectedToolIdxSet.has(i) || isProtectedMeta(meta);
      const inFlight = Boolean(callId) && !resultIds.has(callId);
      const isErr = looksLikeErrorOutput(accessor.text, accessor.isError);
      entries.push({
        msgIdx: i,
        partIdx: j,
        meta,
        accessor,
        origChars: accessor.text.length,
        isAlreadyPruned,
        inProtectedWindow,
        inFlight,
        isErr,
      });
    }
  }

  let currentTokens = workingTokens;
  let dedupCount = 0;
  let prunedCount = webCapCount;

  const replaceEntryWithStub = (entry, stubText, { markPruned = true } = {}) => {
    const oldTokens = estimateTextTokens(entry.accessor.text);
    const newTokens = estimateTextTokens(stubText);
    if (newTokens >= oldTokens) return false;
    entry.accessor.setText(stubText);
    entry.accessor.text = stubText;
    if (markPruned) entry.isAlreadyPruned = true;
    currentTokens = Math.max(0, currentTokens - (oldTokens - newTokens));
    return true;
  };

  const buildBoundedTruncatedStub = (entry, rawText, maxChars) => {
    const header = `${TRUNCATED_PREFIX}${entry.meta.toolName} ${shortDisplayTarget(entry.meta.targetDesc)} (${entry.origChars} chars) — use read with offset/limit for targeted lines instead of re-reading the full file]`;
    const budgetForBody = Math.max(240, maxChars - header.length - 48);
    const headLen = Math.floor(budgetForBody * 0.6);
    const tailLen = Math.max(80, budgetForBody - headLen);
    if (rawText.length <= header.length + headLen + tailLen + 32) return null;
    const head = rawText.slice(0, headLen);
    const tail = rawText.slice(rawText.length - tailLen);
    return `${header}\n${head}\n\n... [omitted ${rawText.length - headLen - tailLen} chars] ...\n\n${tail}`;
  };

  const buildMutationReceipt = (entry, rawText) => {
    const s = String(rawText || "").trim();
    if (s.startsWith("{")) {
      try {
        const obj = JSON.parse(s);
        if (obj && typeof obj === "object") {
          const v = obj.verify && typeof obj.verify === "object" ? obj.verify : {};
          const mod = Array.isArray(obj.files_modified) ? obj.files_modified : [];
          const cre = Array.isArray(obj.files_created) ? obj.files_created : [];
          const errRaw = obj.syntax_errors?.length ? JSON.stringify(obj.syntax_errors) : (obj.error || v.error || "");
          const sumRaw = String(v.summary || obj.message || "").replace(/\s+/g, " ");
          const sumTail = sumRaw.length > 160 ? sumRaw.slice(-160) : sumRaw;
          const base = `[receipt: ${entry.meta.toolName} | ok=${obj.ok} | applied=${obj.applied} | write_ok=${obj.write_ok} | rolled_back=${obj.rolled_back} | mod=${JSON.stringify(mod)} | cre=${JSON.stringify(cre)} | verify=${obj.verify_status ?? v.verify_status ?? ""} | tests_passed=${v.tests_passed ?? ""} | exit=${v.exit_code ?? ""} | err=${String(errRaw).slice(0, 80)} | summary=${sumTail}]`;
          return base.slice(0, 700);
        }
      } catch { /* fall through to text receipt */ }
    }
    const clean = s.replace(/\s+/g, " ");
    const receipt = `[receipt: ${entry.meta.toolName} (${entry.origChars} chars) | err=${entry.isErr} | head=${clean.slice(0, 250)} | tail=${clean.slice(-250)}]`;
    return receipt.slice(0, 700);
  };

  const recentMutationSet = new Set(entries.filter((e) => e.meta.isMutation).slice(-3));

  // Stage A (>35%): deduplicate older reads of identical path+range OR reads superseded by later edits
  const latestReadByKey = new Map();
  for (const e of entries) {
    const k = e.meta.dedupKey || (e.meta.canonPath ? `${e.meta.canonPath}|${e.meta.rangeKey}` : "");
    if (e.meta.isRead && k) {
      latestReadByKey.set(k, e.msgIdx);
    }
  }

  for (const e of entries) {
    if (currentTokens <= dedupThreshold && workingTokens <= startThreshold) break;
    if (e.inProtectedWindow || e.inFlight || e.isAlreadyPruned || e.isErr) continue;
    const key = e.meta.dedupKey || (e.meta.canonPath ? `${e.meta.canonPath}|${e.meta.rangeKey}` : "");
    if (!e.meta.isRead || !key || e.origChars <= 300) continue;

    const entryPaths = e.meta.canonPaths?.length ? e.meta.canonPaths : (e.meta.canonPath ? [e.meta.canonPath] : []);
    const latestReadIdx = latestReadByKey.get(key) ?? -1;
    const hasNewerRead = latestReadIdx > e.msgIdx;
    const hasLaterEdit = mutations.some((mut) => mut.msgIdx > e.msgIdx && entryPaths.includes(mut.canonPath));

    if (hasNewerRead || hasLaterEdit) {
      const reason = hasLaterEdit ? "file edited later" : "newer read exists";
      const stub = `${PRUNED_PREFIX} earlier read of ${shortDisplayTarget(e.meta.targetDesc)} (${e.origChars} chars) — ${reason}; already read earlier; write section summaries to disk before reading later chunks and do NOT re-read the whole range unless a specific line range is missing]`;
      if (replaceEntryWithStub(e, stub)) dedupCount++;
    }
  }

  // Stage A2: even inside protectedToolIdxSet, cap >=3 identical intact non-worklog reads at <=2 copies (preserving newest 2)
  if (currentTokens > dedupThreshold || workingTokens > startThreshold) {
    const intactReadsByKey = new Map();
    for (const e of entries) {
      if (e.inFlight || e.isAlreadyPruned || e.isErr) continue;
      const key = e.meta.dedupKey || (e.meta.canonPath ? `${e.meta.canonPath}|${e.meta.rangeKey}` : "");
      if (!e.meta.isRead || !key || e.origChars <= 300) continue;
      if (isProtectedMeta(e.meta)) continue;
      if (!intactReadsByKey.has(key)) intactReadsByKey.set(key, []);
      intactReadsByKey.get(key).push(e);
    }
    for (const group of intactReadsByKey.values()) {
      if (group.length < 3) continue;
      const excessCount = group.length - 2;
      for (let k = 0; k < excessCount; k++) {
        if (currentTokens <= dedupThreshold && workingTokens <= startThreshold) break;
        const e = group[k];
        const stub = `${PRUNED_PREFIX} earlier duplicate read of ${shortDisplayTarget(e.meta.targetDesc)} (${e.origChars} chars) — newer copies kept; write section summaries to disk before reading later chunks and do NOT re-read]`;
        if (replaceEntryWithStub(e, stub)) dedupCount++;
      }
    }
  }

  // Stage B (>50% -> target 40%): preserve recent <=4KB mutation/verify outputs intact, compact older/>4KB mutations to receipt, prune unprotected tool outputs
  if (currentTokens > startThreshold) {
    for (const passErrors of [false, true]) {
      for (const e of entries) {
        if (currentTokens <= targetTokens) break;
        if (e.inFlight || e.isAlreadyPruned) continue;
        if (e.meta.isMutation) {
          if (e.accessor.text.startsWith("[receipt:")) continue;
          if (recentMutationSet.has(e) && e.accessor.text.length <= 4000) continue;
          const receipt = buildMutationReceipt(e, e.accessor.text);
          if (replaceEntryWithStub(e, receipt)) prunedCount++;
          continue;
        }
        if (e.inProtectedWindow) continue;
        if (!passErrors && e.isErr) continue;
        const minLen = passErrors ? 2400 : 900;
        if (e.origChars <= minLen) continue;
        const stub = `${PRUNED_PREFIX} ${e.meta.toolName} ${shortDisplayTarget(e.meta.targetDesc)} (${e.origChars} chars) — already read earlier; write section summaries to disk before reading later chunks and do NOT re-read the whole range unless a specific line range is missing]`;
        if (replaceEntryWithStub(e, stub)) prunedCount++;
      }
      if (currentTokens <= targetTokens) break;
    }
  }

  // Stage C (>50% still exceeded after Stage A+B): bound-truncate oversized non-worklog entries (head+tail + offset/limit hint)
  if (currentTokens > startThreshold) {
    for (const capChars of [4000, 1200]) {
      for (const passErrors of [false, true]) {
        for (const e of entries) {
          if (currentTokens <= targetTokens) break;
          if (e.inFlight || e.isAlreadyPruned) continue;
          if (isProtectedMeta(e.meta)) continue;
          if (e.meta.isMutation) {
            if (e.accessor.text.startsWith("[receipt:")) continue;
            if (recentMutationSet.has(e) && e.accessor.text.length <= 4000) continue;
            const receipt = buildMutationReceipt(e, e.accessor.text);
            if (replaceEntryWithStub(e, receipt)) prunedCount++;
            continue;
          }
          if (!passErrors && e.isErr) continue;
          const curText = e.accessor.text;
          if (curText.length <= capChars) continue;
          const bounded = buildBoundedTruncatedStub(e, curText, capChars);
          if (bounded && replaceEntryWithStub(e, bounded, { markPruned: false })) {
            prunedCount++;
          }
        }
        if (currentTokens <= startThreshold) break;
      }
      if (currentTokens <= startThreshold) break;
    }
  }

  return {
    changed: dedupCount > 0 || prunedCount > 0,
    beforeTokens,
    afterTokens: currentTokens,
    limitTokens,
    dedupCount,
    prunedCount,
    webCapCount,
    overProtectedBudget: currentTokens > startThreshold,
  };
}

const TASKS_SUBDIR_SKIP = new Set(["node_modules", "__pycache__", "backups", "backup", "scratch", "dist", "build", "venv"]);

export function resolveTasksPath(workspaceDir, maxSubdirs = 30) {
  if (!workspaceDir || typeof workspaceDir !== "string") return null;
  const rootPath = path.join(workspaceDir, "TASKS.md");
  try {
    const st = fs.statSync(rootPath);
    if (st.isFile() && st.size <= 128 * 1024) return rootPath;
  } catch {}
  try {
    const entries = fs.readdirSync(workspaceDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !TASKS_SUBDIR_SKIP.has(d.name.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, maxSubdirs);
    const hits = [];
    for (const d of entries) {
      const subPath = path.join(workspaceDir, d.name, "TASKS.md");
      try {
        const st = fs.statSync(subPath);
        if (st.isFile() && st.size <= 128 * 1024) hits.push(subPath);
      } catch {}
    }
    if (hits.length === 1) return hits[0];
  } catch {}
  return null;
}

export function parseTasksSummaryFromDisk(workspaceDir) {
  if (!workspaceDir || typeof workspaceDir !== "string") return { exists: false };
  const tasksPath = resolveTasksPath(workspaceDir);
  if (!tasksPath) return { exists: false };
  try {
    const st = fs.statSync(tasksPath);
    if (!st.isFile() || st.size > 128 * 1024) return { exists: false };
    const text = fs.readFileSync(tasksPath, "utf8");
    const lines = text.split(/\r?\n/);

    // Pass 1 (pre-branch): strip fenced code lines and detect task-ID section headings
    const TASK_H_RE = /^(#{2,3})\s+([A-Z]{1,10}-\d+)\b(?:\s*[—\-–:]\s*(.+))?/;
    const ANY_H_RE = /^(#{1,6})\s/;
    const ACC_H_RE = /^\s*(?:\*\*|#{2,4})\s*(?:معايير القبول|Acceptance Criteria)\b/i;
    const MANUAL_RE = /(\[manual\]|\[blocked\]|\bBLOCKED\b|\bMANUAL\b|يدوي|يتبقى اختبار الاستخدام البشري|ينتظر اختبارا?ً?\s*بشري|human usability test)/i;

    let goalLine = "";
    const fenced = new Array(lines.length).fill(false);
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const trim = lines[i].trim();
      if (/^(?:```|~~~)/.test(trim)) {
        fenced[i] = true;
        inFence = !inFence;
        continue;
      }
      fenced[i] = inFence;
      if (!inFence && !goalLine && /^#\s+/.test(trim)) {
        goalLine = trim.replace(/^#+\s*/, "").slice(0, 120);
      }
    }

    const taskStarts = [];
    for (let i = 0; i < lines.length; i++) {
      if (!fenced[i] && TASK_H_RE.test(lines[i].trim())) taskStarts.push(i);
    }

    let doneCount = 0;
    let openAutoCount = 0;
    let manualOrBlockedCount = 0;
    let firstOpenTask = "";

    if (taskStarts.length >= 1) {
      for (const s of taskStarts) {
        const tm = TASK_H_RE.exec(lines[s].trim());
        const lvl = tm[1].length;
        const tid = tm[2];
        const ttitle = (tm[3] || "").trim();
        const fullTitle = (ttitle ? `${tid} — ${ttitle}` : tid).slice(0, 140);

        let end = lines.length;
        for (let j = s + 1; j < lines.length; j++) {
          if (fenced[j]) continue;
          const hm = ANY_H_RE.exec(lines[j].trim());
          if (hm && hm[1].length <= lvl) {
            end = j;
            break;
          }
        }

        const body = [];
        let inAcc = false;
        for (let j = s + 1; j < end; j++) {
          if (fenced[j]) continue;
          const ln = lines[j].trim();
          if (ACC_H_RE.test(ln)) {
            inAcc = true;
            continue;
          }
          if (!inAcc) body.push(ln);
        }

        const firstCb = body.find((ln) => /^[-*]\s+\[[ xX]\]/.test(ln)) || "";
        if (/^[-*]\s+\[[xX]\]/.test(firstCb)) {
          doneCount++;
          continue;
        }
        // C2: restrict manual/blocked/يدوي checks ONLY to heading + explicit status lines + primary checkbox
        const statusLines = [lines[s].trim()];
        for (const bl of body) {
          if (/^(?:\*\*)?حالة\s+التنفيذ|\bStatus\s*[:：]/i.test(bl)) statusLines.push(bl);
        }
        if (firstCb) statusLines.push(firstCb);
        if (MANUAL_RE.test(statusLines.join("\n"))) {
          manualOrBlockedCount++;
        } else {
          openAutoCount++;
          if (!firstOpenTask) firstOpenTask = fullTitle;
        }
      }
    } else {
      let inAcc = false;
      for (let i = 0; i < lines.length; i++) {
        if (fenced[i]) continue;
        const line = lines[i].trim();
        if (ACC_H_RE.test(line)) {
          inAcc = true;
          continue;
        }
        if (ANY_H_RE.test(line)) inAcc = false;
        if (inAcc) continue;
        if (/^[-*]\s+\[[xX]\]/.test(line)) {
          doneCount++;
        } else if (/^[-*]\s+\[\s\]/.test(line)) {
          if (MANUAL_RE.test(line)) {
            manualOrBlockedCount++;
          } else {
            openAutoCount++;
            if (!firstOpenTask) firstOpenTask = line.replace(/^[-*]\s+\[\s\]\s*/, "").slice(0, 140);
          }
        } else if (/^[-*]\s+\[(?:manual|blocked)\]/i.test(line)) {
          manualOrBlockedCount++;
        }
      }
    }
    return {
      exists: true,
      path: tasksPath,
      goalLine,
      doneCount,
      openAutoCount,
      manualOrBlockedCount,
      firstOpenTask,
    };
  } catch {
    return { exists: false };
  }
}

export function buildCompactionPinBlock(workspaceDir, tasksSummary) {
  const parts = [
    PIN_MARKER,
    `Workspace: ${workspaceDir || "(current workspace)"}`,
    "CRITICAL: All project files exist directly on local disk via your workspace tools. NEVER ask the user to upload files or a zip archive.",
  ];
  if (tasksSummary?.exists) {
    parts.push(
      `Active TASKS.md: ${tasksSummary.path} | done=${tasksSummary.doneCount}, open_auto=${tasksSummary.openAutoCount}, manual_or_blocked=${tasksSummary.manualOrBlockedCount}`,
    );
    if (tasksSummary.firstOpenTask) {
      parts.push(`Current open task: ${tasksSummary.firstOpenTask}`);
    }
    parts.push("After compaction: re-read TASKS.md first and continue remaining unchecked tasks until finished or BLOCKED.");
  }
  return parts.join("\n").slice(0, 1400);
}

export function injectSystemPin(ev, pinText) {
  if (!ev || !pinText) return false;
  if (Array.isArray(ev.system)) {
    const already = ev.system.some((entry) => {
      const s = typeof entry === "string" ? entry : (entry?.text || "");
      return String(s).includes(PIN_MARKER);
    });
    if (already) return false;
    const expectsObject = ev.system.some((entry) => entry && typeof entry === "object" && "text" in entry);
    ev.system.push(expectsObject ? { type: "text", text: pinText } : pinText);
    return true;
  }
  if (Array.isArray(ev.context)) {
    const already = ev.context.some((entry) => String(entry).includes(PIN_MARKER));
    if (already) return false;
    ev.context.push(pinText);
    return true;
  }
  return false;
}
