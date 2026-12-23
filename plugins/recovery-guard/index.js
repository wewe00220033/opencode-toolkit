// OpenCode Server Plugin: recovery-guard
// Works only for the one provider you name: "options": { "provider": "my-provider" }. Combines Recovery/Revert Guard
// and Action-First Empty-Promise Auto-Continue Guard.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PLUGIN_CONFIG,
  extractErrorDetails,
  injectSystemGuard,
  isTerminalRetryError,
  mergePluginConfig,
  rememberHandledId,
  runRecoveryWorkflow,
  shouldAutoContinueIdle,
  unwrapData,
  verifyIntervention,
  withTimeout,
} from "./guard_core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadLocalConfig() {
  try {
    const cfgPath = path.join(__dirname, "plugin_config.json");
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return mergePluginConfig(raw);
  } catch {
    return { ...DEFAULT_PLUGIN_CONFIG };
  }
}

function makeLogger(cfg) {
  const defaultPath = path.join(os.homedir(), ".config", "opencode", cfg.log_file_name || "recovery_guard.log");
  const file = process.env.RECOVERY_GUARD_LOG || defaultPath;
  const maxBytes = Math.max(65536, Number(cfg.max_log_bytes || 1048576));
  return function logEvent(event, data = {}) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        const st = fs.statSync(file);
        if (st.size > maxBytes) {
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
  };
}

export default {
  id: DEFAULT_PLUGIN_CONFIG.plugin_id,
  async setup(ctx) {
    let disposed = false;
    const cfg = loadLocalConfig();
    cfg.target_provider = String(ctx.options?.provider || cfg.target_provider || "").trim();
    const log = makeLogger(cfg);
    if (!cfg.target_provider) return log("no_provider_set", { hint: "options.provider" });
    const shared = (globalThis.__recoveryGuardShared = globalThis.__recoveryGuardShared || {
      activeSessions: new Set(),
      recentSessions: new Map(),
      handledIds: new Set(),
      nudgedIds: new Set(),
      uiHandledAt: new Map(),
      subscribers: new Map(),
      eventOwner: null,
    });
    if (!shared.handledIds) shared.handledIds = new Set();
    if (!shared.nudgedIds) shared.nudgedIds = new Set();
    if (!shared.uiHandledAt) shared.uiHandledAt = new Map();
    if (!shared.subscribers) shared.subscribers = new Map();
    shared.retryClaims = shared.retryClaims || new Map();
    shared.retryStoppedAt = shared.retryStoppedAt || new Map();
    shared.skipLoggedAt = shared.skipLoggedAt || new Map();
    const handledIds = shared.handledIds;
    const nudgedIds = shared.nudgedIds;
    const uiHandledAt = shared.uiHandledAt;
    const maxMapEntries = Math.max(50, Number(cfg.max_handled_ids || 300));
    function setBounded(map, key, val) {
      map.set(key, val);
      while (map.size > maxMapEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
    }
    const activeSessions = new Set();
    const setupToken = Symbol("recovery_guard_setup");
    const abortController = new AbortController();

    function acquireSession(sessionID) {
      if (activeSessions.has(sessionID) || shared.activeSessions.has(sessionID)) return false;
      activeSessions.add(sessionID);
      shared.activeSessions.add(sessionID);
      return true;
    }

    function releaseSession(sessionID) {
      activeSessions.delete(sessionID);
      shared.activeSessions.delete(sessionID);
    }

    async function processSessionEvent(sessionID, eventError = null, source = "idle") {
      if (disposed || !sessionID || activeSessions.has(sessionID) || shared.activeSessions.has(sessionID)) return;
      const lastRunAt = shared.recentSessions.get(sessionID) || 0;
      const recentWindow = Math.max(500, Number(cfg.dedupe_recent_ms ?? 5000));
      const idleCoalesceWindow = Math.min(recentWindow, 1500);
      if (source === "experimental.idle" && Date.now() - lastRunAt < idleCoalesceWindow) return;
      // A turn this guard has just stopped must always reach the card, even right after a previous one.
      const stoppedByHook = source === "session.execution.failed" && shared.retryStoppedAt.delete(sessionID);
      if (source !== "experimental.idle" && !stoppedByHook && Date.now() - lastRunAt < recentWindow) return;
      if (!acquireSession(sessionID)) return;
      try {
        await evaluateSession(sessionID, eventError, source);
      } catch (err) {
        log("guard_hook_error", { sessionID, source, error: String(err?.message || err) });
      } finally {
        releaseSession(sessionID);
      }
    }

    // Recovery card, then idle auto-continue. The caller holds the session (acquireSession).
    async function evaluateSession(sessionID, eventError, source, snapshot = null) {
      const graceMs = Math.max(100, Number(cfg.desktop_ui_grace_ms ?? 1200));
      const dedupeMs = Math.max(1000, Number(cfg.ui_dedupe_window_ms ?? 15000));
      const hasNativeForm = typeof ctx?.session?.form?.create === "function"
        && typeof ctx?.session?.form?.get === "function";
      if (!hasNativeForm) {
        await new Promise((r) => setTimeout(r, graceMs));
        if (disposed) return;
        const uiTs = uiHandledAt.get(sessionID) || 0;
        if (Date.now() - uiTs < dedupeMs) {
          log("desktop_ui_handling", { sessionID, source });
          return;
        }
      }

      const session = snapshot ? snapshot.session : await readSession(sessionID);
      const messages = (snapshot ? snapshot.messages : await readMessages(sessionID)) || [];

      const recOutcome = await runRecoveryWorkflow({
        ctx,
        sessionID,
        messages,
        session,
        eventError,
        handledIds,
        config: cfg,
        log,
        isDisposed: () => disposed,
      });
      if (source === "session.execution.failed" && isTerminalRetryError(eventError, cfg)
        && ["session_unverified", "child_session", "provider_unknown", "non_target_provider"].includes(recOutcome?.reason)) {
        logSkip(sessionID, null, recOutcome.reason, { source });
      }
      if (recOutcome?.action && recOutcome.action !== "skip") {
        setBounded(shared.recentSessions, sessionID, Date.now());
        log("recovery_workflow_done", { sessionID, source, action: recOutcome.action });
        return;
      }

      if (source === "experimental.idle" && !eventError && typeof ctx?.session?.synthetic === "function") {
        const idleCheck = shouldAutoContinueIdle({ messages, session, nudgedIds, config: cfg });
        if (idleCheck.action === "continue") {
          if (idleCheck.msgId) rememberHandledId(nudgedIds, idleCheck.msgId, cfg.max_handled_ids);
          setBounded(shared.recentSessions, sessionID, Date.now());
          const isPartialCutoff = idleCheck.reasonKind === "unclosed_fence" || idleCheck.reasonKind === "incomplete_stub";
          const prompt = idleCheck.preferArabic
            ? (isPartialCutoff
                ? `[متابعة تلقائية ${idleCheck.round}/${idleCheck.maxContinues}]: ردك انقطع أو لم يكتمل كل المطلوب. كمّل فوراً من نقطة التوقف بالظبط دون إعادة ما سبق حتى تنتهي 100% من كل البنود وبالمصري الواضح.`
                : `[متابعة تلقائية ${idleCheck.round}/${idleCheck.maxContinues}]: نفّذ استدعاء الأداة المطلوب فوراً في كتل tool_call بدون وعود نصية متوقفة، أو قدّم النتيجة النهائية كاملة إذا انتهى كل الفحص وبالمصري الواضح.`)
            : (isPartialCutoff
                ? `[AUTO-CONTINUE ${idleCheck.round}/${idleCheck.maxContinues}]: Your reply stopped mid-block or omitted remaining items. Continue immediately from the exact stopping point without repeating prior text until 100% of requested items are finished.`
                : `[AUTO-CONTINUE ${idleCheck.round}/${idleCheck.maxContinues}]: Do not pause on an empty promise. Invoke your concrete tool_call(s) immediately now, or deliver the complete final answer if finished.`);
          await ctx.session.synthetic({
            sessionID,
            description: idleCheck.preferArabic
              ? `🔄 متابعة تلقائية (${idleCheck.round}/${idleCheck.maxContinues})`
              : `Auto-continue (${idleCheck.round}/${idleCheck.maxContinues})`,
            text: prompt,
            metadata: { source: `${cfg.plugin_id}:action`, round: idleCheck.round, reasonKind: idleCheck.reasonKind },
          });
          log("action_auto_continue", { sessionID, round: idleCheck.round, reasonKind: idleCheck.reasonKind });
        }
      }
    }

    const verifyTimeoutMs = Math.max(100, Number(cfg.verify_timeout_ms ?? 1500));
    const retryMarginMs = Math.max(0, Number(cfg.retry_deadline_margin_ms ?? 250));

    // Several workspaces share this process, so the same skip can be seen more than once.
    function logSkip(sessionID, attempt, reason, extra = {}) {
      const key = `${sessionID}|${attempt ?? "-"}|${extra.source}|${reason}`;
      if (Date.now() - (shared.skipLoggedAt.get(key) || 0) < 5000) return;
      setBounded(shared.skipLoggedAt, key, Date.now());
      log("intervention_skipped", { sessionID, attempt: attempt ?? null, reason, ...extra });
    }

    // One claim per scheduled attempt. Attempt numbers restart on every turn, so the message id is part of the key;
    // without an id the claim only lasts a few seconds.
    function claimAttempt(sessionID, assistantMessageID, attempt) {
      const key = `${sessionID}|${assistantMessageID || "-"}|${attempt ?? "-"}`;
      const seenAt = shared.retryClaims.get(key);
      if (seenAt !== undefined && (assistantMessageID || Date.now() - seenAt < 10000)) return false;
      setBounded(shared.retryClaims, key, Date.now());
      return true;
    }

    async function readSession(sessionID) {
      return unwrapData(await ctx.session.get({ sessionID }));
    }

    async function readMessages(sessionID) {
      const rawCtx = await ctx.session.context({ sessionID });
      return Array.isArray(rawCtx) ? rawCtx : (Array.isArray(rawCtx?.data) ? rawCtx.data : null);
    }

    // Primary path: OpenCode asks before it schedules a retry and passes the attempted model with the original error.
    // Answering { retry: false } ends the turn with that error, and session.execution.failed then opens the card.
    // Any doubt, error or delay leaves OpenCode's own decision untouched. This callback must never throw.
    async function onRetryDecision(ev) {
      try {
        if (disposed || !ev?.sessionID || !ev.decision?.retry) return;
        if (!isTerminalRetryError(ev.error, cfg)) return;
        let session = null;
        try {
          session = await withTimeout(readSession(ev.sessionID), verifyTimeoutMs, "session_get");
        } catch (err) {
          logSkip(ev.sessionID, ev.attempt, "lookup_failed", { source: "retry_hook", error: String(err?.message || err) });
          return;
        }
        if (disposed || !ev.decision?.retry) return;
        const verdict = verifyIntervention({
          session,
          sessionID: ev.sessionID,
          error: ev.error,
          providerID: ev.model?.providerID || "",
          config: cfg,
        });
        if (!verdict.allow) {
          logSkip(ev.sessionID, ev.attempt, verdict.reason, { source: "retry_hook", providerID: verdict.providerID ?? null });
          return;
        }
        ev.decision = { retry: false };
        setBounded(shared.retryStoppedAt, ev.sessionID, Date.now());
        log("retry_stopped", { sessionID: ev.sessionID, attempt: ev.attempt ?? null, code: extractErrorDetails(ev.error).code });
      } catch (err) {
        log("guard_hook_error", { sessionID: ev?.sessionID ?? null, source: "retry_hook", error: String(err?.message || err) });
      }
    }

    // Fallback path: reached for a target failure only when the hook above did not stop the retry.
    async function onRetryScheduled(ev) {
      const data = ev?.data || {};
      const sessionID = data.sessionID || ev?.sessionID;
      const error = data.error || ev?.error || null;
      const attempt = data.attempt ?? null;
      const assistantMessageID = data.assistantMessageID || "";
      const source = "session.retry.scheduled";
      if (disposed || !sessionID || !isTerminalRetryError(error, cfg)) return;
      if (!claimAttempt(sessionID, assistantMessageID, attempt)) return;
      if (!acquireSession(sessionID)) {
        logSkip(sessionID, attempt, "session_busy", { source });
        return;
      }
      try {
        const verify = (session, messages) => verifyIntervention({
          session, sessionID, error, messages, assistantMessageID, attempt, at: data.at ?? null, marginMs: retryMarginMs, config: cfg,
        });
        let session = null;
        let messages = null;
        let verdict = null;
        try {
          [session, messages] = await withTimeout(
            Promise.all([readSession(sessionID), readMessages(sessionID)]), verifyTimeoutMs, "session_lookup");
          verdict = verify(session, messages);
          if (verdict.allow) {
            // Read once more: nothing is awaited between this check and the interrupt call.
            messages = await withTimeout(readMessages(sessionID), verifyTimeoutMs, "session_recheck");
            verdict = verify(session, messages);
          }
        } catch (err) {
          logSkip(sessionID, attempt, "lookup_failed", { source, error: String(err?.message || err) });
          return;
        }
        if (disposed) return;
        if (!verdict.allow) {
          logSkip(sessionID, attempt, verdict.reason, { source, providerID: verdict.providerID ?? null });
          return;
        }
        if (typeof ctx?.session?.interrupt !== "function") {
          logSkip(sessionID, attempt, "interrupt_unavailable", { source });
          return;
        }
        log("retry_intercepted", { sessionID, attempt, code: extractErrorDetails(error).code, providerID: verdict.providerID });
        try {
          const res = unwrapData(await withTimeout(ctx.session.interrupt({ sessionID }), 5000, "interrupt"));
          if (res?.interrupted === false) {
            logSkip(sessionID, attempt, "nothing_interrupted", { source });
            return;
          }
        } catch (err) {
          log("interrupt_failed", { sessionID, attempt, error: String(err?.message || err) });
          return;
        }
        // The interrupt replaces the stored error with "Step interrupted", so the card uses the earlier snapshot.
        await evaluateSession(sessionID, error, source, { session, messages });
      } catch (err) {
        log("guard_hook_error", { sessionID, source, error: String(err?.message || err) });
      } finally {
        releaseSession(sessionID);
      }
    }

    function promoteNextSubscriber() {
      if (shared.eventOwner) return;
      for (const [tok, entry] of shared.subscribers.entries()) {
        if (!entry.isDisposed()) {
          entry.start();
          break;
        }
        shared.subscribers.delete(tok);
      }
    }

    function startSubscriberLoop() {
      if (disposed || shared.eventOwner || typeof ctx?.event?.subscribe !== "function") return;
      shared.eventOwner = setupToken;
      (async () => {
        try {
          const stream = ctx.event.subscribe({
            types: cfg.event_types,
            signal: abortController.signal,
          });
          for await (const ev of stream) {
            if (disposed || shared.eventOwner !== setupToken) break;
            if (ev?.type === "form.created") {
              const frm = ev?.data?.form || ev?.data;
              const sid = frm?.sessionID;
              if (sid && String(frm?.id || "").startsWith("frm_recovery_")) {
                setBounded(uiHandledAt, sid, Date.now());
              }
              continue;
            }
            if (ev?.type === "session.revert.staged") {
              const sid = ev?.data?.sessionID;
              if (sid) setBounded(uiHandledAt, sid, Date.now());
              continue;
            }
            if (ev?.type === "session.retry.scheduled") {
              Promise.resolve().then(() => onRetryScheduled(ev));
              continue;
            }
            const sessionID = ev?.data?.sessionID || ev?.sessionID;
            const evErr = ev?.type === "session.execution.failed" ? (ev?.data?.error || ev?.error || null) : null;
            Promise.resolve().then(() => processSessionEvent(sessionID, evErr, ev?.type || "event"));
          }
        } catch (err) {
          if (!disposed && !abortController.signal.aborted) {
            log("event_stream_error", { error: String(err?.message || err) });
          }
        } finally {
          shared.subscribers.delete(setupToken);
          if (shared.eventOwner === setupToken) shared.eventOwner = null;
          promoteNextSubscriber();
        }
      })();
    }

    if (typeof ctx?.event?.subscribe === "function") {
      shared.subscribers.set(setupToken, { isDisposed: () => disposed, start: startSubscriberLoop });
      if (!shared.eventOwner) startSubscriberLoop();
    }

    await ctx.session.hook(
      "context",
      async (ev) => {
        if (disposed) return;
        injectSystemGuard(ev, cfg);
      },
      { providerID: cfg.target_provider || "" },
    );

    try {
      await ctx.session.hook("retry", onRetryDecision, { providerID: cfg.target_provider || "" });
    } catch (err) {
      log("retry_hook_unavailable", { error: String(err?.message || err) }); // the event fallback still works
    }

    await ctx.session.hook("experimental.idle", async (ev) => {
      if (disposed) return;
      if (Array.isArray(ev?.background) && ev.background.length > 0) return;
      await processSessionEvent(ev?.sessionID, null, "experimental.idle");
    });

    log("plugin_setup", {
      targetProvider: cfg.target_provider,
      appVersion: ctx?.app?.version ?? null,
      hasNativeForm: typeof ctx?.session?.form?.create === "function",
      hasInterrupt: typeof ctx?.session?.interrupt === "function",
      hasCompact: typeof ctx?.session?.compact === "function",
    });

    return () => {
      disposed = true;
      shared.subscribers.delete(setupToken);
      const wasOwner = shared.eventOwner === setupToken;
      if (wasOwner) shared.eventOwner = null;
      abortController.abort();
      if (wasOwner) promoteNextSubscriber();
    };
  },
};
