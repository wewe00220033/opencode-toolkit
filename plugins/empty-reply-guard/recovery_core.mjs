// Core of the empty-reply-guard add-on. No OpenCode here, so it can be tested alone.

export const DEFAULT_PLUGIN_CONFIG = Object.freeze({
  plugin_id: "empty-reply-guard",
  target_provider: "",
  terminal_codes: [
    "content_policy_block",
    "response_interrupted",
    "message_not_sent",
    "region_unavailable",
    "empty_response",
    "stream_aborted",
    "upstream_blocked",
    "sandbox_hijack",
  ],
  card_title: "رد فاضي أو حظر محتوى",
  card_header: "الإجراء المطلوب",
  option_revert: {
    value: "revert_edit",
    label: "الرجوع للخطوة السابقة وإعادة الصياغة",
    description: "التراجع لآخر نقطة سليمة واستعادة نص السؤال للتعديل أو تغيير الصيغة أو تبديل الموديل",
  },
  option_end: {
    value: "end_session",
    label: "إنهاء المحادثة",
    description: "إزالة الخطوة الفاشلة والعودة لآخر نقطة سليمة مع رسالة إنهاء من OpenCode",
  },
  completion_notice: "✅ تم تنظيف الخطوة الفاشلة والعودة لآخر نقطة سليمة. انتهت المحادثة بناءً على اختيارك دون أي استهلاك إضافي من الرصيد.",
  fallback_notice_template: "⚠️ تعذّر إكمال رد المزود ({error_code}). تم إيقاف التكرار التلقائي حفاظاً على الرصيد.\n\n📝 نص رسالتك الأصلية:\n> {prompt_preview}",
  form_poll_interval_ms: 350,
  form_wait_timeout_ms: 900000,
  max_handled_ids: 300,
  desktop_ui_grace_ms: 1200,
  ui_dedupe_window_ms: 15000,
  event_types: [
    "session.execution.failed",
    "session.execution.succeeded",
    "form.created",
    "session.revert.staged",
  ],
  log_file_name: "empty_reply_guard.log",
});

export function mergePluginConfig(rawCfg = null) {
  if (!rawCfg || typeof rawCfg !== "object") return { ...DEFAULT_PLUGIN_CONFIG };
  return {
    ...DEFAULT_PLUGIN_CONFIG,
    ...rawCfg,
    event_types: Array.isArray(rawCfg.event_types) && rawCfg.event_types.length
      ? [...rawCfg.event_types]
      : [...DEFAULT_PLUGIN_CONFIG.event_types],
    option_revert: { ...DEFAULT_PLUGIN_CONFIG.option_revert, ...(rawCfg.option_revert || {}) },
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
    errObj?.data?.error?.code
    || errObj?.data?.code
    || errObj?.code
    || errObj?.error?.code
    || "",
  ).trim();

  let msg = String(
    errObj?.data?.error?.message
    || errObj?.data?.message
    || errObj?.message
    || errObj?.error?.message
    || "",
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
  if (!code) {
    if (errType === "provider.content-filter") {
      code = "content_policy_block";
    } else {
      code = errType;
    }
  }
  return { code, message: msg };
}

export function isTerminalError(code, msg, config = DEFAULT_PLUGIN_CONFIG) {
  const c = String(code || "").trim().replace(/-/g, "_"); // OpenCode 2.6.7 writes it "empty-response"
  const m = String(msg || "").toLowerCase();
  const allowed = new Set(config.terminal_codes || DEFAULT_PLUGIN_CONFIG.terminal_codes);
  if (allowed.has(c) || c === "provider.content_filter" || c.startsWith("upstream_blocked")) return true;
  if (m.includes("content_policy") || m.includes("empty_response") || m.includes("رد فاضي") || m.includes("provider_terminal_error")) {
    return true;
  }
  for (const tc of allowed) {
    if (m.includes(tc)) return true;
  }
  return false;
}

export function findPrecedingUserMessage(messages, targetMsgIndex = null) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const end = targetMsgIndex === null ? messages.length - 1 : Math.min(targetMsgIndex, messages.length - 1);
  for (let i = end; i >= 0; i--) {
    if (messages[i]?.type === "user") {
      return { msg: messages[i], index: i };
    }
  }
  return null;
}

function findLatestProviderId(messages, fromIndex, session) {
  for (let i = Math.min(fromIndex, messages.length - 1); i >= 0; i--) {
    const m = messages[i];
    if (m?.model?.providerID) return m.model.providerID;
  }
  return session?.model?.providerID || "";
}

export function shouldHandleRecovery({ messages, session, eventError = null, handledIds = new Set(), config = DEFAULT_PLUGIN_CONFIG }) {
  if (session?.parentID) {
    return { handle: false, reason: "child_session" };
  }
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) {
    return { handle: false, reason: "empty_context" };
  }

  // OpenCode 2.4.4 appends { type: "idle", outcome, error } at the tail before triggering experimental.idle
  let tailIdx = list.length - 1;
  let lastIdle = null;
  while (tailIdx >= 0 && list[tailIdx]?.type === "idle") {
    if (!lastIdle) lastIdle = list[tailIdx];
    tailIdx -= 1;
  }
  if (tailIdx < 0) {
    return { handle: false, reason: "idle_only" };
  }

  const lastContentMsg = list[tailIdx];
  const providerID = findLatestProviderId(list, tailIdx, session);
  const combinedErr = lastContentMsg?.error || lastIdle?.error || eventError;
  const rawErrJson = String(combinedErr?.response?.body || combinedErr?.data?.responseBody || "");
  const isTargetProvider = (Boolean(config.target_provider) && providerID === config.target_provider)
    || (!providerID && rawErrJson.includes("provider_terminal_error"));
  if (!isTargetProvider) {
    return { handle: false, reason: "non_target_provider" };
  }

  // Case A: Assistant turn present with error OR silent empty completion
  if (lastContentMsg?.type === "assistant") {
    const failedKey = String(lastContentMsg.id || "");
    if (failedKey && handledIds.has(failedKey)) {
      return { handle: false, reason: "already_handled" };
    }
    const { code, message } = extractErrorDetails(combinedErr);
    const bodyText = extractText(lastContentMsg);
    const hasTools = hasToolCalls(lastContentMsg);
    const emptyCompleted = !combinedErr
      && lastContentMsg.time?.completed !== undefined
      && !bodyText
      && !hasTools
      && lastIdle?.outcome !== "cancelled";
    const isTerminal = isTerminalError(code, message, config);

    if (!isTerminal && !emptyCompleted) {
      return { handle: false, reason: "not_empty_or_terminal" };
    }
    const resolvedCode = emptyCompleted && !code ? "empty_response" : (code || "content_policy_block");
    const userFound = findPrecedingUserMessage(list, tailIdx - 1);
    if (!userFound) {
      return { handle: false, reason: "missing_user_message" };
    }
    return {
      handle: true,
      failedKey: failedKey || `err_${userFound.msg.id}`,
      failedMsg: lastContentMsg,
      failedUserMsg: userFound.msg,
      failedPromptText: extractText(userFound.msg),
      errorCode: resolvedCode,
      errorMessage: message || "تم إيقاف الرد لحماية الرصيد.",
    };
  }

  // Case B: session error / idle failure emitted before an assistant message object was appended
  const preAsstErr = lastIdle?.error || eventError;
  if (preAsstErr && lastContentMsg?.type === "user") {
    const { code, message } = extractErrorDetails(preAsstErr);
    if (!isTerminalError(code, message, config)) {
      return { handle: false, reason: "non_terminal_session_error" };
    }
    const failedKey = `user_err_${lastContentMsg.id}`;
    if (handledIds.has(failedKey)) {
      return { handle: false, reason: "already_handled" };
    }
    return {
      handle: true,
      failedKey,
      failedMsg: lastContentMsg,
      failedUserMsg: lastContentMsg,
      failedPromptText: extractText(lastContentMsg),
      errorCode: code || "content_policy_block",
      errorMessage: message || "تم إيقاف الرد لحماية الرصيد.",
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
    id: `frm_empty_${String(failedKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 44)}`,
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
  if (status && status !== "answered") {
    return { decision: status === "pending" ? "pending" : "cancelled", customText: "" };
  }
  const ans = stateOrForm.answer || stateOrForm.state?.answer || {};
  let raw = ans.q0 ?? Object.values(ans)[0];
  if (Array.isArray(raw)) raw = raw[0];
  const val = String(raw || "").trim();
  if (!val) return { decision: "cancelled", customText: "" };

  if (val === config.option_revert.value || val === config.option_revert.label) {
    return { decision: "revert_edit", customText: "" };
  }
  if (val === config.option_end.value || val === config.option_end.label) {
    return { decision: "end_session", customText: "" };
  }
  return { decision: "revert_custom", customText: val };
}

export function detectCapabilities(ctx) {
  return {
    formCreate: typeof ctx?.session?.form?.create === "function",
    formGet: typeof ctx?.session?.form?.get === "function",
    revertStage: typeof ctx?.session?.revert?.stage === "function",
    revertCommit: typeof ctx?.session?.revert?.commit === "function",
    synthetic: typeof ctx?.session?.synthetic === "function",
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
  acquireFallbackLock = null,
}) {
  const cfg = mergePluginConfig(config);
  const check = shouldHandleRecovery({ messages, session, eventError, handledIds, config: cfg });
  if (!check.handle) {
    return { action: "skip", reason: check.reason };
  }

  rememberHandledId(handledIds, check.failedKey, cfg.max_handled_ids);
  const caps = detectCapabilities(ctx);

  // Graceful Capability Fallback if future OpenCode changes form/revert APIs
  if (!caps.formCreate || !caps.revertStage) {
    const safeKey = String(check.failedKey || "unknown").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
    const fbId = `msg_empty_fb_${safeKey}`;
    const alreadyInMessages = Array.isArray(messages) && messages.some(
      (m) => m && (m.id === fbId || (m.metadata?.fallback === true && m.metadata?.failedKey === check.failedKey)),
    );
    if (alreadyInMessages) {
      log("capability_fallback_deduped", { sessionID, failedKey: check.failedKey, reason: "already_in_messages" });
      return { action: "skip", reason: "fallback_already_emitted" };
    }
    if (typeof acquireFallbackLock === "function" && !acquireFallbackLock(sessionID, check.failedKey)) {
      log("capability_fallback_deduped", { sessionID, failedKey: check.failedKey, reason: "lock_held" });
      return { action: "skip", reason: "fallback_locked" };
    }
    log("capability_fallback", { sessionID, caps, errorCode: check.errorCode, failedKey: check.failedKey });
    if (caps.synthetic) {
      const preview = String(check.failedPromptText || "").slice(0, 600);
      const text = cfg.fallback_notice_template
        .replace("{error_code}", check.errorCode)
        .replace("{prompt_preview}", preview);
      await ctx.session.synthetic({
        sessionID,
        id: fbId,
        text,
        description: "تنبيه رد فاضي",
        resume: false,
        metadata: { source: cfg.plugin_id, fallback: true, errorCode: check.errorCode, failedKey: check.failedKey },
      });
    }
    return { action: "capability_fallback", errorCode: check.errorCode };
  }

  if (typeof acquireFallbackLock === "function" && !acquireFallbackLock(sessionID, `${check.failedKey}:form`)) {
    log("recovery_card_deduped", { sessionID, failedKey: check.failedKey, reason: "lock_held" });
    return { action: "skip", reason: "recovery_card_locked" };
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

  const created = unwrapData(await ctx.session.form.create(formPayload));
  const formID = created?.id || formPayload.id;
  log("recovery_card_created", { sessionID, formID, errorCode: check.errorCode, failedKey: check.failedKey });

  const resolved = waitForDecision
    ? await waitForDecision(ctx, sessionID, formID, cfg)
    : await pollFormUntilSettled(ctx, sessionID, formID, cfg, isDisposed);

  const parsed = parseFormDecision(resolved, cfg);
  log("recovery_card_settled", { sessionID, formID, decision: parsed.decision });

  if (parsed.decision === "cancelled") {
    return { action: "cancelled", formID };
  }

  if (parsed.decision === "end_session") {
    await ctx.session.revert.stage({ sessionID, messageID: check.failedUserMsg.id, files: false });
    if (caps.revertCommit) {
      await ctx.session.revert.commit({ sessionID });
    }
    if (caps.synthetic) {
      await ctx.session.synthetic({
        sessionID,
        id: `msg_empty_end_${String(check.failedKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)}`,
        text: cfg.completion_notice,
        description: "إنهاء المحادثة",
        resume: false,
        metadata: { source: cfg.plugin_id, action: "end_session" },
      });
    }
    return { action: "end_session", formID };
  }

  // Option 1 (revert_edit) or Option 1 with custom replacement prompt:
  await ctx.session.revert.stage({
    sessionID,
    messageID: check.failedUserMsg.id,
    files: false,
  });
  return {
    action: parsed.decision,
    formID,
    restoredPrompt: parsed.customText || check.failedPromptText,
  };
}

export async function pollFormUntilSettled(ctx, sessionID, formID, cfg, isDisposed = () => false) {
  const stepMs = Math.max(100, Number(cfg.form_poll_interval_ms || 350));
  const deadline = Date.now() + Math.max(5000, Number(cfg.form_wait_timeout_ms || 900000));
  while (!isDisposed() && Date.now() < deadline) {
    try {
      const detail = unwrapData(await ctx.session.form.get({ sessionID, formID }));
      const st = detail?.state?.status || detail?.status;
      if (!st || st !== "pending") {
        return detail;
      }
    } catch {
      return { status: "cancelled" };
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return { status: "cancelled" };
}
