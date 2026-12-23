// OpenCode Server Plugin: action-first-guard. Choose the providers it watches: "options": { "providers": ["my-provider"] }.
// Prevents models from stopping mid-task with empty promises ("Let me run...", "انتظر حتى أنتهي...")
// without emitting a tool call in the same turn.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "action-first-guard";
export const RULE_MARKER = "[ACTION_FIRST_V4]";
export const DEFAULT_LOG_FILE = path.join(os.homedir(), ".config", "opencode", "action_first_guard.log");
export const MAX_AUTO_CONTINUES = 35;
export const MAX_CONSECUTIVE_STALLS = 2;
const MAX_LOG_BYTES = 1024 * 1024;
const ARABIC_SCRIPT_RE = /[\u0600-\u06FF]/;

export const ACTION_FIRST_SYSTEM_DIRECTIVE = `${RULE_MARKER}
CRITICAL OPENCODE EXECUTION & LANGUAGE RULES (ACTION-FIRST — MANDATORY FOR EVERY TURN):
1. ZERO TEXT BEFORE FINAL REPORT: When more files, tests, git commands, or checks remain, output ZERO visible assistant text characters (NOT EVEN ONE SENTENCE such as "Understood...", "Let me get...", "Good.", or "The modified files..."). Emit ONLY tool_use calls silently. Any message with 0 tool calls immediately stops OpenCode!
2. SILENT TOOL CHAINING: Chain read/glob/grep/shell/MCP calls turn after turn with empty visible text until every batch is finished. Put scratchpad thoughts only inside hidden reasoning tokens.
3. ARABIC OUTPUT RULE (قاعدة اللغة العربية الإلزامية): Whenever the user's messages contain Arabic (even if paths/logs are English), NEVER emit English explanations or progress chatter. The ONLY visible text you emit must be clear, simple Egyptian Arabic (العربية المصرية البسيطة والواضحة), keeping only file paths, symbols, and CLI commands in backticks.
4. BATCH LARGE AUDITS CLEANLY: For large codebases (>40 files), run focused batches silently via tools, then deliver one complete final report at the end.
5. ONLY STOP WITHOUT TOOLS WHEN: (a) the complete final report in the user's language is 100% finished, OR (b) a genuine blocking decision requires user choice (present numbered choices clearly in the user's language and end with a question).`;

function logFilePath() {
  return process.env.ACTION_FIRST_GUARD_LOG || DEFAULT_LOG_FILE;
}

function logEvent(event, data = {}) {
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

const FALSE_BACKGROUND_WORK_RE =
  /(?:لا تحتاج فعل أي شيء|انتظر حتى أنتهي|أنتظر حتى أنتهي|فقط أنتظر حتى|سأكمل وأعود بتقرير|no action needed from you|just waiting\/reading|otherwise continuing|will deliver the full report at the end)/i;

const BLOCKING_QUESTION_RE =
  /(?:[؟?]\s*$|(?:رد بـ|اختر\s+(?:رقم|أحد)|اختار\s+رقم|reply with\s*(?:1|a|your)|which\s+(?:option|one)\b|do you want me to\b|how would you like to proceed))/i;

const ACTIVE_PROMISE_TAIL_RE =
  /\b(?:(?:now\s+)?(?:let me|let'?s)\s+(?!know\b|be clear\b|clarify\b|explain\b|reassure\b|confirm\b|restate\b)(?:now\s+|just\s+|first\s+|also\s+|quickly\s+|next\s+)?[a-z]{2,18}|(?:now\s+)?i(?:'ll| will)\s+(?!wait\b|stop\b|ask\b|let you know\b)(?:now\s+|just\s+|first\s+|also\s+|next\s+|quickly\s+)?[a-z]{2,18}|(?:need to|have to|going to|gonna|still need to)\s+(?:get|grab|fetch|find|read|check|run|inspect|grep|search|scan|trace|open|diff|view|print|dump|list|test|verify|look|see|analyze|examine|review|audit|retry|use|patch)|(?:^|[.!\n]\s*)(?:now|next)\s+(?:for\b|to\b|(?:inspect|check|read|run|get|fetch|find|grep|scan|trace|open|test|verify|look|dump|diff|view|list|use|patch|retry)\b)|(?:^|[.!\n]\s*)(?:use\s+(?:powershell|bash|python|git|rg|grep|pytest|sed|read|glob)|(?:inspect|check|read|run|grep|trace|view|open|verify)\s+(?:exact|the|those|these|around|remaining))\b|(?:checking|reading|inspecting|scanning|running|fetching|tracing|looking at)\s+[^.\n]{1,70}\s+(?:next|now)|remaining:)\b/i;

const ARABIC_PROMISE_TAIL_RE =
  /(?:(?:^|\n|\.\s*)(?:سأبدأ|سأفحص|سأقرأ|سأشغّل|سأتحقق|سأكمل|سأجلب|سأفتح|سأبحث|سأعود بتقرير)|خليني (?:أشوف|أقرأ|أفحص|أجيب|أتأكد|أشغل)|الحالة الآن:\s*قرأت|جاري (?:قراءة|فحص|تشغيل|البحث)|متبقي:\s*)/i;

const ENGLISH_PROSE_SENTENCE_RE = /[a-z]{3,}\s+[a-z]{2,}/;

export function detectEmptyPromise(text, options = {}) {
  const s = String(text || "").trim();
  if (!s) return false;
  const tail = s.slice(-500);

  if (FALSE_BACKGROUND_WORK_RE.test(s)) {
    return true;
  }

  if (BLOCKING_QUESTION_RE.test(tail)) {
    return false;
  }

  if (s.length > 2200 && !ACTIVE_PROMISE_TAIL_RE.test(tail.slice(-260))) {
    return false;
  }

  if (ACTIVE_PROMISE_TAIL_RE.test(tail)) {
    return true;
  }

  if (s.length < 1000 && ARABIC_PROMISE_TAIL_RE.test(tail)) {
    return true;
  }

  if (
    options.preferArabic &&
    options.hadToolCallsInTurn &&
    s.length < 1600 &&
    !ARABIC_SCRIPT_RE.test(s) &&
    ENGLISH_PROSE_SENTENCE_RE.test(s) &&
    !/^```[\s\S]*```$/.test(s)
  ) {
    return true;
  }

  return false;
}

export function buildAutoContinuePrompt(round, maxRounds = MAX_AUTO_CONTINUES, options = {}) {
  if (options.preferArabic) {
    return (
      `[متابعة تلقائية ${round}/${maxRounds} — نفّذ الأدوات فوراً وبصمت وبالمصري فقط]: ` +
      "توقفك برسالة نصية بدون استدعاء أداة يوقف OpenCode تلقائياً. " +
      'ممنوع تماماً كتابة أي ملاحظات إنجليزية وسط الشغل مثل "Let me check" أو "Good." أو "The modified files...". ' +
      "نفّذ استدعاءات الأدوات المطلوبة (`read` / `glob` / `grep` / `shell`) الآن فوراً بدون نص تمهيدي إنجليزي. " +
      "وعندما تنتهي من كل الفحص، اكتب التقرير النهائي الكامل بالعربية المصرية البسيطة والواضحة مباشرة (تُترك أسماء الملفات والأوامر كما هي فقط)."
    );
  }
  return (
    `[AUTO-CONTINUE ${round}/${maxRounds} — NO EMPTY PROMISES]: ` +
    "You just ended your turn with status/promise prose and ZERO tool calls, which automatically paused OpenCode. " +
    "Do NOT write intermediate chatter ('Let me...', 'Good.', 'waiting', etc.) before tool calls. " +
    "Invoke your concrete `read` / `glob` / `grep` / `shell` / MCP tool call(s) IMMEDIATELY in this turn silently, " +
    "or if all work is truly complete, deliver the full final report directly now."
  );
}

function unwrapData(res) {
  return res && typeof res === "object" && "data" in res && res.data !== undefined ? res.data : res;
}

function extractTextFromMessage(msg) {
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

export function conversationPrefersArabic(messages, session = null) {
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (msg?.type === "user" && ARABIC_SCRIPT_RE.test(extractTextFromMessage(msg))) {
        return true;
      }
    }
  }
  return typeof session?.title === "string" && ARABIC_SCRIPT_RE.test(session.title);
}

function hasToolCalls(msg) {
  if (!msg || !Array.isArray(msg.content)) return false;
  return msg.content.some((p) => p && p.type === "tool");
}

function countConsecutiveZeroToolStalls(sliceAfterUser) {
  let stalls = 0;
  for (let i = sliceAfterUser.length - 1; i >= 0; i--) {
    const item = sliceAfterUser[i];
    if (item?.type === "assistant") {
      if (hasToolCalls(item)) break;
      continue;
    }
    if (item?.type === "synthetic" && item.metadata?.source === PLUGIN_ID) {
      stalls += 1;
    }
  }
  return stalls;
}

export function createActionGuard(deps = {}) {
  const idleProviders = new Set(deps.providers || []);
  const maxContinues = deps.maxAutoContinues ?? MAX_AUTO_CONTINUES;
  const maxStalls = deps.maxConsecutiveStalls ?? MAX_CONSECUTIVE_STALLS;
  const lastNudgedAssistantBySession = new Map();
  const loggedContextSessions = new Set();

  function injectSystemRule(ev) {
    if (!ev || !Array.isArray(ev.system)) return;
    if (!ev.system.some((entry) => String(entry).includes(RULE_MARKER))) {
      ev.system.push(ACTION_FIRST_SYSTEM_DIRECTIVE);
    }
    const sid = ev.sessionID;
    if (sid && !loggedContextSessions.has(sid)) {
      if (loggedContextSessions.size > 500) loggedContextSessions.clear();
      loggedContextSessions.add(sid);
      logEvent("context_guard_active", {
        sessionID: sid,
        modelID: ev.model?.id ?? null,
        marker: RULE_MARKER,
      });
    }
  }

  async function onIdle(ctx, ev) {
    const sessionID = ev?.sessionID;
    if (!sessionID) return { action: "skip", reason: "missing_session_id" };
    if (Array.isArray(ev?.background) && ev.background.length > 0) {
      return { action: "skip", reason: "background_active" };
    }

    const session = unwrapData(await ctx.session.get({ sessionID }));
    if (session?.parentID) {
      return { action: "skip", reason: "child_session" };
    }

    const contextRaw = await ctx.session.context({ sessionID });
    const messages = Array.isArray(contextRaw) ? contextRaw : (Array.isArray(contextRaw?.data) ? contextRaw.data : []);
    if (messages.length === 0) {
      return { action: "skip", reason: "empty_context" };
    }

    const lastMsg = messages[messages.length - 1];
    if (!lastMsg || lastMsg.type !== "assistant") {
      return { action: "skip", reason: "last_not_assistant" };
    }
    if (lastMsg.error) {
      return { action: "skip", reason: "assistant_error" };
    }

    const providerID = lastMsg.model?.providerID || session?.model?.providerID;
    if (!idleProviders.has(providerID)) {
      return { action: "skip", reason: "non_target_provider" };
    }

    if (hasToolCalls(lastMsg)) {
      return { action: "skip", reason: "has_tool_calls" };
    }

    if (lastMsg.id && lastNudgedAssistantBySession.get(sessionID) === lastMsg.id) {
      return { action: "skip", reason: "duplicate_msg" };
    }

    let lastRealUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.type === "user") {
        lastRealUserIdx = i;
        break;
      }
    }

    const sliceAfterUser = messages.slice(lastRealUserIdx + 1);
    const preferArabic = conversationPrefersArabic(messages, session);
    const hadToolCallsInTurn = sliceAfterUser.some((m) => m?.type === "assistant" && hasToolCalls(m));
    const text = extractTextFromMessage(lastMsg);
    if (!detectEmptyPromise(text, { preferArabic, hadToolCallsInTurn })) {
      return { action: "skip", reason: "not_empty_promise" };
    }

    const priorNudges = sliceAfterUser.filter(
      (m) => m?.type === "synthetic" && m?.metadata?.source === PLUGIN_ID,
    ).length;

    if (priorNudges >= maxContinues) {
      logEvent("auto_continue_skipped", { sessionID, reason: "max_rounds", priorNudges });
      return { action: "skip", reason: "max_rounds" };
    }

    const consecutiveStalls = countConsecutiveZeroToolStalls(sliceAfterUser);
    if (consecutiveStalls >= maxStalls) {
      logEvent("auto_continue_skipped", { sessionID, reason: "stall_limit", consecutiveStalls });
      return { action: "skip", reason: "stall_limit" };
    }

    if (lastMsg.id) {
      lastNudgedAssistantBySession.set(sessionID, lastMsg.id);
    }

    const nextRound = priorNudges + 1;
    await ctx.session.synthetic({
      sessionID,
      description: preferArabic
        ? `🔄 متابعة تلقائية لتنفيذ الأدوات (${nextRound}/${maxContinues})`
        : `Auto-continue tools (${nextRound}/${maxContinues})`,
      text: buildAutoContinuePrompt(nextRound, maxContinues, { preferArabic }),
      metadata: { source: PLUGIN_ID, round: nextRound },
    });

    logEvent("auto_continue_triggered", {
      sessionID,
      round: nextRound,
      preferArabic,
      modelID: lastMsg.model?.id ?? null,
      preview: text.slice(0, 120),
    });
    return { action: "continued", round: nextRound };
  }

  return { injectSystemRule, onIdle };
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    let disposed = false;
    const providers = [ctx.options?.providers].flat().map((p) => String(p || "").trim()).filter(Boolean);
    if (providers.length === 0) return logEvent("no_provider_set", { hint: "options.providers" });
    const guard = createActionGuard({ providers });

    for (const providerID of providers) {
      await ctx.session.hook(
        "context",
        async (ev) => {
          if (disposed) return;
          guard.injectSystemRule(ev);
        },
        { providerID },
      );
    }

    await ctx.session.hook("experimental.idle", async (ev) => {
      if (disposed) return;
      try {
        await guard.onIdle(ctx, ev);
      } catch (err) {
        logEvent("auto_continue_error", {
          sessionID: ev?.sessionID ?? null,
          error: String(err?.message || err),
        });
      }
    });

    logEvent("plugin_setup", { providers, appVersion: ctx?.app?.version ?? null });
    return () => {
      disposed = true;
    };
  },
};
