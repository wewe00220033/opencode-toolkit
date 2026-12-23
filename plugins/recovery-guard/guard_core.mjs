// Isolated OpenCode guard core for one chosen provider:
// 1. Recovery & Revert Guard: catches empty/blocked responses and lets the user
//    revert to composer, compact & start fresh, or end cleanly.
// 2. Action-First Idle Guard: prevents mid-task empty promises without tool_calls
//    (bounded by max_consecutive_stalls = 2 and max_auto_continues = 20).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __guardDir = path.dirname(fileURLToPath(import.meta.url));
const __realGuardDir = (() => {
  try {
    return fs.realpathSync(__guardDir);
  } catch {
    return __guardDir;
  }
})();
const ARABIC_SCRIPT_RE = /[\u0600-\u06FF]/;

function readRawPluginConfig() {
  try {
    const cfgPath = path.join(__guardDir, "plugin_config.json");
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    }
  } catch { /* non-fatal */ }
  return {};
}

const RAW_PLUGIN_CONFIG = readRawPluginConfig();
export const SYSTEM_GUARD_MARKER = String(RAW_PLUGIN_CONFIG.system_guard_marker || "[LOCAL_CODING_GUARD_V1]");
export const SYSTEM_GUARD_DIRECTIVE = `${SYSTEM_GUARD_MARKER}
CRITICAL LOCAL WORKSPACE CODING & COMPLETION RULES:
1. ACTION-FIRST (ZERO EMPTY PROMISES): When more reads, edits, or tests remain, emit ONLY \`\`\`tool_call blocks silently. Any message ending with prose and 0 tool calls pauses OpenCode!
2. 100% PROMPT COMPLETION: If the prompt specifies N parts, files, fixes, or checks, finish ALL of them before emitting your final summary — NEVER stop after 1/4 or 1/2 and omit the rest.
3. READ -> EDIT -> VERIFY: Read exact target lines first, preserve existing code outside scope, and always run syntax/test checks before claiming a project works.
4. WORKSPACE GROUNDING & ARABIC FIDELITY: Stay anchored strictly in the user's active local workspace, declared rules, and verified test results without inventing unverified claims. When the user writes in Arabic, write final explanations in clear Egyptian Arabic (keeping paths, symbols, and commands verbatim in backticks).`;

const FALSE_BACKGROUND_WORK_RE =
  /(?:لا تحتاج فعل أي شيء|انتظر حتى أنتهي|أنتظر حتى أنتهي|سأكمل وأعود بتقرير|no action needed from you|will deliver the full report at the end)/i;
const BLOCKING_QUESTION_RE =
  /(?:[؟?]\s*$|(?:رد بـ|اختر\s+(?:رقم|أحد)|reply with\s*(?:1|a|your)|which\s+(?:option|one)\b|do you want me to\b|how would you like to proceed))/i;
const ACTIVE_PROMISE_TAIL_RE =
  /\b(?:(?:now\s+)?(?:let me|let'?s)\s+(?!know\b|be clear\b|clarify\b|explain\b)[a-z]{2,18}|(?:now\s+)?i(?:'ll| will)\s+(?!wait\b|stop\b|ask\b|let you know\b)[a-z]{2,18}|(?:need to|have to|going to|gonna|still need to)\s+(?:get|grab|fetch|find|read|check|run|inspect|grep|search|scan|trace|open|diff|view|test|verify|look|analyze|review))\b/i;
const ARABIC_PROMISE_TAIL_RE =
  /(?:(?:^|\n|\.\s*)(?:سأبدأ|سأفحص|سأقرأ|سأشغّل|سأتحقق|سأكمل|سأجلب|سأفتح|سأبحث)|خليني (?:أشوف|أقرأ|أفحص|أجيب|أتأكد|أشغل)|جاري (?:قراءة|فحص|تشغيل|البحث))/i;
const INCOMPLETE_STUB_TAIL_RE =
  /(?:يتبع\s*\.{0,3}$|سأكمل (?:الباقي|باقي)\b|to be continued\s*\.{0,3}$|continued in (?:the )?next\b|in (?:the )?next (?:message|reply|turn)\b|مالياش وصول للملفات|لا أملك صلاحية قراءة الملفات|don't have access to (?:your )?local files)/i;
const ENGLISH_PROSE_RE = /[a-z]{3,}\s+[a-z]{2,}/;

export function injectSystemGuard(ev, cfg = null) {
  if (!ev || !Array.isArray(ev.system)) return false;
  const marker = String(cfg?.system_guard_marker || SYSTEM_GUARD_MARKER);
  if (ev.system.some((entry) => String(entry).includes(marker))) return false;
  ev.system.push(String(cfg?.system_guard_directive || SYSTEM_GUARD_DIRECTIVE));
  return true;
}

export function loadSharedTerminalMarkers() {
  const candidates = [
    path.join(__realGuardDir, "..", "shared", "terminal_markers.json"),
    path.join(__guardDir, "..", "shared", "terminal_markers.json"),
    path.join(__guardDir, "terminal_markers.json"),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) {
        const parsed = JSON.parse(fs.readFileSync(cand, "utf8"));
        return {
          default_empty_message: String(parsed.default_empty_message || ""),
          terminal_codes: Array.isArray(parsed.terminal_codes) ? parsed.terminal_codes : [],
          terminal_phrases: Array.isArray(parsed.terminal_phrases) ? parsed.terminal_phrases : [],
        };
      }
    } catch { /* try next candidate */ }
  }
  return { default_empty_message: "", terminal_codes: [], terminal_phrases: [] };
}

export function loadDefaultPluginConfig() {
  const fileCfg = readRawPluginConfig();
  const markers = loadSharedTerminalMarkers();
  return Object.freeze({
    plugin_id: fileCfg.plugin_id || "recovery-guard",
    target_provider: fileCfg.target_provider || "",
    ...fileCfg,
    terminal_codes: markers.terminal_codes,
    terminal_phrases: markers.terminal_phrases,
  });
}

const SHARED_MARKERS = loadSharedTerminalMarkers();

export const DEFAULT_PLUGIN_CONFIG = loadDefaultPluginConfig();

export function mergePluginConfig(rawCfg = null) {
  if (!rawCfg || typeof rawCfg !== "object") return { ...DEFAULT_PLUGIN_CONFIG };
  return {
    ...DEFAULT_PLUGIN_CONFIG,
    ...rawCfg,
    event_types: Array.isArray(rawCfg.event_types) && rawCfg.event_types.length
      ? [...rawCfg.event_types]
      : [...DEFAULT_PLUGIN_CONFIG.event_types],
    option_revert: { ...DEFAULT_PLUGIN_CONFIG.option_revert, ...(rawCfg.option_revert || {}) },
    option_compact: {
      ...(DEFAULT_PLUGIN_CONFIG.option_compact || { value: "compact_new_chat", label: "ضغط السياق والمتابعة", description: "" }),
      ...(rawCfg.option_compact || {}),
    },
    option_end: { ...DEFAULT_PLUGIN_CONFIG.option_end, ...(rawCfg.option_end || {}) },
  };
}

export function unwrapData(res) {
  return res && typeof res === "object" && "data" in res && res.data !== undefined ? res.data : res;
}

export function extractText(msg) {
  if (!msg || typeof msg !== "object") return "";
  if (typeof msg.text === "string" && msg.text.trim()) return msg.text.trim();
  if (Array.isArray(msg.content)) {
    const joined = msg.content
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (joined) return joined;
  }
  if (typeof msg.metadata?.displayText === "string" && msg.metadata.displayText.trim()) {
    return msg.metadata.displayText.trim();
  }
  return "";
}

export function hasToolCalls(msg) {
  if (!msg || !Array.isArray(msg.content)) return false;
  return msg.content.some((p) => p && p.type === "tool");
}

export function extractErrorDetails(errObj, depth = 0) {
  if (!errObj || depth > 3) return { code: "", message: "" };
  if (typeof errObj === "string") return { code: "", message: errObj };

  let code = String(
    errObj?.data?.error?.code || errObj?.data?.code || errObj?.code || errObj?.error?.code || "",
  ).trim();
  let msg = String(
    errObj?.data?.error?.message || errObj?.data?.message || errObj?.message || errObj?.error?.message || "",
  ).trim();

  const rawBody = errObj?.response?.body ?? errObj?.data?.responseBody ?? errObj?.body;
  if (typeof rawBody === "string" && rawBody.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawBody);
      const bodyCode = String(parsed?.error?.code || parsed?.code || "").trim();
      const bodyMsg = String(parsed?.error?.message || parsed?.message || "").trim();
      if (bodyCode) code = bodyCode;
      if (bodyMsg && (!msg || msg.length < bodyMsg.length)) msg = bodyMsg;
    } catch { /* ignore */ }
  }

  if (!code && errObj?.cause) {
    const sub = extractErrorDetails(errObj.cause, depth + 1);
    if (sub.code) code = sub.code;
    if (!msg && sub.message) msg = sub.message;
  }

  const errType = String(errObj?.type || errObj?.name || "").trim();
  if (!code) code = errType;
  return { code, message: msg };
}

export function isTerminalProviderError(code, msg, config = DEFAULT_PLUGIN_CONFIG) {
  const c = String(code || "").trim().toLowerCase();
  const m = String(msg || "").toLowerCase();
  const codes = new Set((config.terminal_codes || SHARED_MARKERS.terminal_codes).map((x) => String(x).toLowerCase()));
  const phrases = (config.terminal_phrases || SHARED_MARKERS.terminal_phrases).map((x) => String(x).toLowerCase());
  if (c && (codes.has(c) || c.startsWith("upstream_blocked"))) return true;
  for (const ph of phrases) {
    if (ph && m.includes(ph)) return true;
  }
  for (const tc of codes) {
    if (tc && m.includes(tc)) return true;
  }
  return false;
}

function findPrecedingUserMessage(messages, targetMsgIndex = null) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const end = targetMsgIndex === null ? messages.length - 1 : Math.min(targetMsgIndex, messages.length - 1);
  for (let i = end; i >= 0; i--) {
    if (messages[i]?.type === "user") return { msg: messages[i], index: i };
  }
  return null;
}

// --- Provider isolation gate -------------------------------------------------------------
// Fail-closed: a session is touched only when it was really read, is a root session, and the failed attempt itself
// belongs to the target provider. Missing or conflicting data always means "do not intervene".

export function verifyRootSession(session, sessionID = "") {
  if (!session || typeof session !== "object" || !session.id) return { ok: false, reason: "session_unverified" };
  if (sessionID && String(session.id) !== String(sessionID)) return { ok: false, reason: "session_mismatch" };
  if (session.parentID) return { ok: false, reason: "child_session" };
  return { ok: true, reason: "" };
}

function tailContentIndex(list) {
  let idx = list.length - 1;
  while (idx >= 0 && list[idx]?.type === "idle") idx -= 1;
  return idx;
}

// Provider of one message only. Stored user messages carry no model, so the session's current model is the fallback.
// It never walks back to older messages: after a model switch those belong to another provider.
export function resolveMessageProvider(msg, session) {
  return String(msg?.model?.providerID || session?.model?.providerID || "");
}

export function isTerminalRetryError(err, config = DEFAULT_PLUGIN_CONFIG) {
  if (!err) return false;
  const rawBody = String(err?.response?.body || err?.data?.responseBody || "");
  if (rawBody.includes("provider_terminal_error")) return true;
  const { code, message } = extractErrorDetails(err);
  return isTerminalProviderError(code, message, config);
}

/**
 * Decide whether a failed attempt may be stopped by this guard.
 * - "retry" hook: pass `providerID` (the attempted model). It runs before the retry is scheduled.
 * - "session.retry.scheduled" event: pass `messages`, `assistantMessageID`, `attempt` and `at`.
 */
export function verifyIntervention({
  session,
  sessionID = "",
  error = null,
  providerID = null,
  messages = null,
  assistantMessageID = "",
  attempt = null,
  at = null,
  now = Date.now(),
  marginMs = 250,
  config = DEFAULT_PLUGIN_CONFIG,
}) {
  const deny = (reason, extra = {}) => ({ allow: false, reason, ...extra });
  const root = verifyRootSession(session, sessionID);
  if (!root.ok) return deny(root.reason);

  let provider = providerID === null ? "" : String(providerID || "");
  if (providerID === null) {
    if (!Array.isArray(messages) || messages.length === 0) return deny("context_unavailable");
    const tailIdx = tailContentIndex(messages);
    const tail = messages[tailIdx];
    if (assistantMessageID) {
      const failed = messages.find((m) => m?.type === "assistant" && m.id === assistantMessageID);
      if (!failed) return deny("failed_message_not_found");
      if (tail !== failed) return deny("newer_message_exists");
      if (failed.time?.completed !== undefined) return deny("attempt_already_finished");
      if (!failed.retry) return deny("retry_state_missing");
      if (attempt !== null && failed.retry.attempt !== attempt) return deny("attempt_changed");
      provider = String(failed.model?.providerID || "");
    } else {
      if (tail?.type !== "assistant" && tail?.type !== "user") return deny("failed_message_not_found");
      provider = resolveMessageProvider(tail, session);
    }
  }
  if (!provider) return deny("provider_unknown");
  if (provider !== (config.target_provider || "")) return deny("non_target_provider", { providerID: provider });
  if (!isTerminalRetryError(error, config)) return deny("non_terminal_error", { providerID: provider });
  if (at !== null && at !== undefined) {
    const atMs = typeof at === "number" ? at : Date.parse(at);
    if (!Number.isFinite(atMs)) return deny("retry_time_invalid", { providerID: provider });
    if (now >= atMs - marginMs) return deny("too_late", { providerID: provider });
  }
  return { allow: true, reason: "", providerID: provider };
}

export async function withTimeout(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}_timeout`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function shouldHandleRecovery({ messages, session, eventError = null, handledIds = new Set(), config = DEFAULT_PLUGIN_CONFIG }) {
  const root = verifyRootSession(session);
  if (!root.ok) return { handle: false, reason: root.reason };
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return { handle: false, reason: "empty_context" };

  let tailIdx = list.length - 1;
  let lastIdle = null;
  while (tailIdx >= 0 && list[tailIdx]?.type === "idle") {
    if (!lastIdle) lastIdle = list[tailIdx];
    tailIdx -= 1;
  }
  if (tailIdx < 0) return { handle: false, reason: "idle_only" };

  const lastContentMsg = list[tailIdx];
  const providerID = resolveMessageProvider(lastContentMsg, session);
  const combinedErr = lastContentMsg?.error || lastIdle?.error || eventError;
  if (!providerID) return { handle: false, reason: "provider_unknown" };
  if (providerID !== (config.target_provider || "")) return { handle: false, reason: "non_target_provider" };

  if (lastContentMsg?.type === "assistant") {
    const failedKey = String(lastContentMsg.id || "");
    if (failedKey && handledIds.has(failedKey)) return { handle: false, reason: "already_handled" };

    const { code, message } = extractErrorDetails(combinedErr);
    const bodyText = extractText(lastContentMsg);
    const hasTools = hasToolCalls(lastContentMsg);
    const emptyCompleted = !combinedErr
      && lastContentMsg.time?.completed !== undefined
      && !bodyText
      && !hasTools
      && lastIdle?.outcome !== "cancelled";
    const isTerminal = isTerminalProviderError(code, message, config);
    if (!isTerminal && !emptyCompleted) return { handle: false, reason: "not_empty_or_terminal" };

    const userFound = findPrecedingUserMessage(list, tailIdx - 1);
    if (!userFound) return { handle: false, reason: "missing_user_message" };

    return {
      handle: true,
      failedKey: failedKey || `err_${userFound.msg.id}`,
      failedMsg: lastContentMsg,
      failedUserMsg: userFound.msg,
      failedPromptText: extractText(userFound.msg),
      errorCode: emptyCompleted && !code ? "empty_response" : (code || "empty_response"),
      errorMessage: message || "لم يرجع رد من الموديل.",
    };
  }

  const preAsstErr = lastIdle?.error || eventError;
  if (preAsstErr && lastContentMsg?.type === "user") {
    const { code, message } = extractErrorDetails(preAsstErr);
    if (!isTerminalProviderError(code, message, config)) return { handle: false, reason: "non_terminal_session_error" };
    const failedKey = `user_err_${lastContentMsg.id}`;
    if (handledIds.has(failedKey)) return { handle: false, reason: "already_handled" };
    return {
      handle: true,
      failedKey,
      failedMsg: lastContentMsg,
      failedUserMsg: lastContentMsg,
      failedPromptText: extractText(lastContentMsg),
      errorCode: code || "empty_response",
      errorMessage: message || "لم يرجع رد من الموديل.",
    };
  }

  return { handle: false, reason: "last_not_target_failure" };
}

export function buildRecoveryFormPayload({ sessionID, failedKey, failedUserMsg, failedPromptText, errorCode, errorMessage, config = DEFAULT_PLUGIN_CONFIG }) {
  const safePreview = String(failedPromptText || "").replace(/\s+/g, " ").trim().slice(0, 140);
  const desc = [
    `السبب المرصود: ${errorCode}`,
    errorMessage ? `التفصيل: ${errorMessage}` : "",
    safePreview ? `السؤال: "${safePreview}"` : "",
  ].filter(Boolean).join("\n");

  return {
    id: `frm_recovery_${String(failedKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 42)}`,
    sessionID,
    title: config.card_title,
    metadata: {
      kind: "question",
      source: config.plugin_id,
      failedKey,
      failedUserMessageID: failedUserMsg?.id || null,
      failedPromptText: failedPromptText || "",
      errorCode,
    },
    fields: [
      {
        key: "q0",
        title: config.card_header,
        description: desc,
        type: "string",
        options: [
          {
            value: config.option_revert.value,
            label: config.option_revert.label,
            description: config.option_revert.description,
          },
          ...(config.option_compact?.value ? [{
            value: config.option_compact.value,
            label: config.option_compact.label,
            description: config.option_compact.description,
          }] : []),
          {
            value: config.option_end.value,
            label: config.option_end.label,
            description: config.option_end.description,
          },
        ],
        custom: true,
      },
    ],
  };
}

export function parseFormDecision(stateOrForm, config = DEFAULT_PLUGIN_CONFIG) {
  if (!stateOrForm || typeof stateOrForm !== "object") return { decision: "cancelled", customText: "" };
  const status = stateOrForm.status || stateOrForm.state?.status;
  if (status && status !== "answered") return { decision: status === "pending" ? "pending" : "cancelled", customText: "" };
  const ans = stateOrForm.answer || stateOrForm.state?.answer || {};
  let raw = ans.q0 ?? Object.values(ans)[0];
  if (Array.isArray(raw)) raw = raw[0];
  const val = String(raw || "").trim();
  if (!val) return { decision: "cancelled", customText: "" };
  if (val === config.option_revert.value || val === config.option_revert.label) return { decision: "revert_edit", customText: "" };
  if (config.option_compact && (val === config.option_compact.value || val === config.option_compact.label)) {
    return { decision: "compact_new_chat", customText: "" };
  }
  if (val === config.option_end.value || val === config.option_end.label) return { decision: "end_session", customText: "" };
  return { decision: "revert_custom", customText: val };
}

export function detectCapabilities(ctx) {
  return {
    formCreate: typeof ctx?.session?.form?.create === "function",
    formGet: typeof ctx?.session?.form?.get === "function",
    revertStage: typeof ctx?.session?.revert?.stage === "function",
    revertCommit: typeof ctx?.session?.revert?.commit === "function",
    synthetic: typeof ctx?.session?.synthetic === "function",
    compact: typeof ctx?.session?.compact === "function",
    interrupt: typeof ctx?.session?.interrupt === "function",
    prompt: typeof ctx?.session?.prompt === "function",
  };
}

export function rememberHandledId(handledIds, key, maxSize = 300) {
  if (!key) return;
  handledIds.add(key);
  while (handledIds.size > maxSize) {
    const oldest = handledIds.values().next().value;
    handledIds.delete(oldest);
  }
}

export async function pollFormUntilSettled(ctx, sessionID, formID, cfg, isDisposed = () => false) {
  const stepMs = Math.max(100, Number(cfg.form_poll_interval_ms || 350));
  const deadline = Date.now() + Math.max(5000, Number(cfg.form_wait_timeout_ms || 900000));
  while (!isDisposed() && Date.now() < deadline) {
    try {
      const detail = unwrapData(await ctx.session.form.get({ sessionID, formID }));
      const st = detail?.state?.status || detail?.status;
      if (!st || st !== "pending") {
        const cancelReason = String(detail?.state?.message || detail?.cancelReason || detail?.message || "");
        return detail && typeof detail === "object" ? { ...detail, cancelReason } : { status: "cancelled", cancelReason: "empty_form_detail" };
      }
    } catch (err) {
      return { status: "cancelled", cancelReason: "poll_error", error: String(err?.message || err) };
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return { status: "cancelled", cancelReason: "poll_timeout" };
}

export async function runRecoveryWorkflow({
  ctx,
  sessionID,
  messages,
  session,
  eventError = null,
  handledIds = new Set(),
  config = DEFAULT_PLUGIN_CONFIG,
  log = () => {},
  waitForDecision = null,
  isDisposed = () => false,
}) {
  const cfg = mergePluginConfig(config);
  const check = shouldHandleRecovery({ messages, session, eventError, handledIds, config: cfg });
  if (!check.handle) return { action: "skip", reason: check.reason };

  rememberHandledId(handledIds, check.failedKey, cfg.max_handled_ids);
  const caps = detectCapabilities(ctx);

  if (!caps.formCreate || !caps.formGet) {
    log("capability_fallback", { sessionID, caps, errorCode: check.errorCode });
    if (caps.synthetic) {
      const preview = String(check.failedPromptText || "").slice(0, 600);
      const text = cfg.fallback_notice_template
        .replace("{error_code}", check.errorCode)
        .replace("{prompt_preview}", preview);
      await ctx.session.synthetic({
        sessionID,
        id: `msg_recovery_fb_${String(check.failedKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)}`,
        text,
        description: "تنبيه الاستعادة",
        resume: false,
        metadata: { source: cfg.plugin_id, fallback: true, errorCode: check.errorCode },
      });
    }
    return { action: "capability_fallback", errorCode: check.errorCode };
  }

  const formPayload = buildRecoveryFormPayload({
    sessionID,
    failedKey: check.failedKey,
    failedUserMsg: check.failedUserMsg,
    failedPromptText: check.failedPromptText,
    errorCode: check.errorCode,
    errorMessage: check.errorMessage,
    config: cfg,
  });

  const startedAt = Date.now();
  const created = unwrapData(await ctx.session.form.create(formPayload));
  const formID = created?.id || formPayload.id;
  log("recovery_card_created", { sessionID, formID, errorCode: check.errorCode, failedKey: check.failedKey });

  const resolved = waitForDecision
    ? await waitForDecision(ctx, sessionID, formID, cfg)
    : await pollFormUntilSettled(ctx, sessionID, formID, cfg, isDisposed);

  const elapsedMs = Date.now() - startedAt;
  const cancelReason = String(resolved?.state?.message || resolved?.cancelReason || resolved?.message || "");
  const parsed = parseFormDecision(resolved, cfg);
  log("recovery_card_settled", { sessionID, formID, decision: parsed.decision, elapsedMs, cancelReason });

  if (parsed.decision === "cancelled") {
    const fastCancelMs = Math.max(200, Number(cfg.fast_cancel_ms ?? 1500));
    const isAutoCancel = elapsedMs <= fastCancelMs || /non-interactive|couldn't be shown|poll_error/i.test(cancelReason);
    if (isAutoCancel) {
      log("recovery_card_auto_cancelled", { sessionID, formID, elapsedMs, cancelReason });
      if (caps.synthetic && cfg.fallback_on_fast_form_cancel !== false) {
        const preview = String(check.failedPromptText || "").slice(0, 600);
        const text = cfg.fallback_notice_template
          .replace("{error_code}", check.errorCode)
          .replace("{prompt_preview}", preview);
        await ctx.session.synthetic({
          sessionID,
          id: `msg_recovery_cx_${String(check.failedKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)}`,
          text,
          description: "تنبيه الاستعادة",
          resume: false,
          metadata: { source: cfg.plugin_id, fallback: true, autoCancelled: true, errorCode: check.errorCode },
        });
        return { action: "cancelled_fallback", formID, cancelReason };
      }
      handledIds.delete(check.failedKey);
    }
    return { action: "cancelled", formID, cancelReason };
  }

  if (parsed.decision === "end_session") {
    if (caps.revertStage) {
      await ctx.session.revert.stage({ sessionID, messageID: check.failedUserMsg.id, files: false });
      if (caps.revertCommit) await ctx.session.revert.commit({ sessionID });
    }
    if (caps.synthetic) {
      await ctx.session.synthetic({
        sessionID,
        id: `msg_recovery_end_${String(check.failedKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)}`,
        text: cfg.completion_notice,
        description: "إنهاء المحادثة",
        resume: false,
        metadata: { source: cfg.plugin_id, action: "end_session" },
      });
    }
    return { action: "end_session", formID };
  }

  if (parsed.decision === "compact_new_chat") {
    if (caps.revertStage) {
      await ctx.session.revert.stage({ sessionID, messageID: check.failedUserMsg.id, files: false });
      if (caps.revertCommit) await ctx.session.revert.commit({ sessionID });
    }
    if (caps.compact) {
      await ctx.session.compact({ sessionID });
    }
    if (caps.synthetic) {
      await ctx.session.synthetic({
        sessionID,
        id: `msg_recovery_cmp_${String(check.failedKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)}`,
        text: "🗜️ تم تنظيف الخطوة الفاشلة وضغط سياق المحادثة. يمكنك الآن كتابة البرومبت الجديد واختيار أي موديل تريده بحرية.",
        description: "ضغط سياق المحادثة للمتابعة",
        resume: false,
        metadata: { source: cfg.plugin_id, action: "compact_new_chat" },
      });
    }
    return { action: "compact_new_chat", formID };
  }

  if (caps.revertStage) {
    await ctx.session.revert.stage({
      sessionID,
      messageID: check.failedUserMsg.id,
      files: false,
    });
  }
  if (parsed.decision === "revert_custom" && parsed.customText && caps.prompt) {
    if (caps.revertStage && caps.revertCommit) {
      await ctx.session.revert.commit({ sessionID });
    }
    await ctx.session.prompt({ sessionID, text: parsed.customText });
  } else if (parsed.decision === "revert_edit" && !caps.revertStage && caps.synthetic) {
    const preview = String(check.failedPromptText || "").slice(0, 500);
    await ctx.session.synthetic({
      sessionID,
      id: `msg_recovery_rev_${String(check.failedKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)}`,
      text: `↩️ تم عزل الخطوة الفاشلة. اكتب صياغتك الجديدة أو بدّل الموديل بحرية في OpenCode وسيتابع الكوبري بشات جديد مضغوط السياق.\n\n📝 سؤالك السابق:\n> ${preview}`,
      description: "جاهز لإعادة الصياغة وتبديل الموديل",
      resume: false,
      metadata: { source: cfg.plugin_id, action: "revert_edit" },
    });
  }
  return {
    action: parsed.decision,
    formID,
    restoredPrompt: parsed.customText || check.failedPromptText,
  };
}

export function hasUnclosedCodeFence(text) {
  let fenceChar = "";
  let fenceLen = 0;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const cleanLine = rawLine.replace(/^(?:[ \t]*>[ \t]?)+/, "");
    const m = cleanLine.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    const run = m[1];
    const ch = run[0];
    const tail = m[2] || "";
    if (!fenceChar) {
      if (ch === "`" && tail.includes("`")) continue;
      fenceChar = ch;
      fenceLen = run.length;
    } else if (ch === fenceChar && run.length >= fenceLen && /^[ \t]*$/.test(tail)) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return Boolean(fenceChar);
}

export function classifyIncompleteTurn(text, options = {}) {
  const s = String(text || "").trim();
  if (!s) return "";
  if (hasUnclosedCodeFence(s)) return "unclosed_fence";
  if (/\[BRIDGE_TOOL_PARSE_ERROR\]|Upstream truncated a tool_call block/i.test(s)) return "broken_tool_call";
  const tail = s.slice(-500);
  if (INCOMPLETE_STUB_TAIL_RE.test(tail)) return "incomplete_stub";
  if (FALSE_BACKGROUND_WORK_RE.test(s)) return "empty_promise";
  if (BLOCKING_QUESTION_RE.test(tail)) return "";
  if (s.length > 2200 && !ACTIVE_PROMISE_TAIL_RE.test(tail.slice(-260))) return "";
  if (ACTIVE_PROMISE_TAIL_RE.test(tail)) return "empty_promise";
  if (s.length < 1000 && ARABIC_PROMISE_TAIL_RE.test(tail)) return "empty_promise";
  if (
    options.preferArabic &&
    options.hadToolCallsInTurn &&
    s.length < 1200 &&
    !ARABIC_SCRIPT_RE.test(s) &&
    ENGLISH_PROSE_RE.test(s) &&
    !/^```[\s\S]*```$/.test(s)
  ) {
    return "english_chatter";
  }
  return "";
}

export function detectEmptyPromise(text, options = {}) {
  return Boolean(classifyIncompleteTurn(text, options));
}

export function shouldAutoContinueIdle({ messages, session, nudgedIds = new Set(), config = DEFAULT_PLUGIN_CONFIG }) {
  const root = verifyRootSession(session);
  if (!root.ok) return { action: "skip", reason: root.reason };
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return { action: "skip", reason: "empty_context" };

  let tailIdx = list.length - 1;
  while (tailIdx >= 0 && list[tailIdx]?.type === "idle") tailIdx -= 1;
  if (tailIdx < 0) return { action: "skip", reason: "idle_only" };

  const lastMsg = list[tailIdx];
  if (!lastMsg || lastMsg.type !== "assistant" || lastMsg.error) return { action: "skip", reason: "not_clean_assistant" };

  const providerID = resolveMessageProvider(lastMsg, session);
  if (providerID !== (config.target_provider || "")) return { action: "skip", reason: "non_target_provider" };
  if (hasToolCalls(lastMsg)) return { action: "skip", reason: "has_tool_calls" };
  if (lastMsg.id && nudgedIds.has(lastMsg.id)) return { action: "skip", reason: "duplicate_msg" };

  let lastUserIdx = -1;
  for (let i = tailIdx - 1; i >= 0; i--) {
    if (list[i]?.type === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const sliceAfterUser = list.slice(lastUserIdx + 1, tailIdx + 1);
  const preferArabic = sliceAfterUser.some((m) => m?.type === "user" && ARABIC_SCRIPT_RE.test(extractText(m)))
    || (lastUserIdx >= 0 && ARABIC_SCRIPT_RE.test(extractText(list[lastUserIdx])));
  const hadToolCallsInTurn = sliceAfterUser.some((m) => m?.type === "assistant" && hasToolCalls(m));

  const text = extractText(lastMsg);
  const incompleteKind = classifyIncompleteTurn(text, { preferArabic, hadToolCallsInTurn });
  if (!incompleteKind) return { action: "skip", reason: "not_empty_promise" };

  const priorNudges = sliceAfterUser.filter(
    (m) => m?.type === "synthetic" && m?.metadata?.source === `${config.plugin_id}:action`,
  ).length;
  const maxContinues = Number(config.max_auto_continues ?? 20);
  if (priorNudges >= maxContinues) return { action: "skip", reason: "max_rounds" };

  let stalls = 0;
  for (let i = sliceAfterUser.length - 1; i >= 0; i--) {
    const it = sliceAfterUser[i];
    if (it?.type === "assistant") {
      if (hasToolCalls(it)) break;
      continue;
    }
    if (it?.type === "synthetic" && it?.metadata?.source === `${config.plugin_id}:action`) {
      stalls += 1;
    }
  }
  const maxStalls = Number(config.max_consecutive_stalls ?? 2);
  if (stalls >= maxStalls) return { action: "skip", reason: "stall_limit" };

  return {
    action: "continue",
    reasonKind: incompleteKind,
    msgId: lastMsg.id || null,
    round: priorNudges + 1,
    maxContinues,
    preferArabic,
  };
}
