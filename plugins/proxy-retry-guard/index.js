// OpenCode Server Plugin: proxy-retry-guard
// How long OpenCode keeps trying when your own model proxy fails. Set its provider id: "options": { "provider": "my-proxy" }.
//   - 503 with "reason=<why> retry_after_sec=<n>": the pool is refilling or empty. Wait as long as the proxy asks, then go on.
//   - 503 without that hint, or 504 turn_budget_exhausted (240s per try): one retry, because repeating only adds load.
// When it finally gives up, a chat the owner opened gets a short Arabic card with a "continue" button. A worker's chat
// gets none: its parent sees the failure. Anything unexpected leaves OpenCode's own decision untouched.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PLUGIN_ID = "proxy-retry-guard";
const MAX_LOG_BYTES = 1048576;
const MAX_KEPT = 300;
const MAX_DELAY_MS = 60_000;
const SPREAD_MS = 2_000;          // several workers get the same hint; do not let them all come back at once
const STEP_LIMIT_MS = 300_000;    // no new retry starts later than this after the first error of the step
// A gateway may add its own text after the hint, so there is no `$` here.
const HINT = /\breason=(pool_refreshing|pool_exhausted|ping_burst_throttled)\s+retry_after_sec=(\d+)\b/;
const HINT_RETRIES = { pool_refreshing: 6, pool_exhausted: 4, ping_burst_throttled: 2 };
// Status and text must both match, so other 503/504 errors keep OpenCode's default retries.
const CAPPED_ERRORS = [
  { reason: "turn_budget_exhausted", status: 504, re: /turn_budget_exhausted|turn exceeded its [\d.]+\s*s budget/i },
  { reason: "proxy_gateway_unavailable", status: 503, re: /proxy_gateway_unavailable|no healthy proxies available/i },
];
const POOL_TEXT = "الخدمة اللي الموديل بيعدّي منها واقفة دلوقتي، ولسه مارجعتش.";
const CARD_TEXT = {
  pool_refreshing: POOL_TEXT,
  pool_exhausted: POOL_TEXT,
  proxy_gateway_unavailable: POOL_TEXT,
  ping_burst_throttled: "طلبات كتير وصلت للخدمة في نفس اللحظة.",
  turn_budget_exhausted: "الموديل خد أكتر من 4 دقايق من غير ما يخلّص رده.",
};

function log(event, data = {}) {
  try {
    const file = process.env.PROXY_RETRY_GUARD_LOG
      || path.join(os.homedir(), ".config", "opencode", "proxy_retry_guard.log");
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...data }) + "\n", "utf8");
  } catch { /* logging must never affect a turn */ }
}

// OpenCode loads the plugin once per folder and reloads it now and then, so a waiting card must outlive one instance.
const shared = (globalThis.__proxyRetryGuard ??= { steps: new Map(), stopped: new Map(), cards: new Map() });
function keep(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_KEPT) map.delete(map.keys().next().value);
}
/** Returns the entry once: with several instances listening, only the first one acts on it. */
function take(map, key) {
  const value = map.get(key);
  map.delete(key);
  return value;
}

/** { reason, retries, waitMs } for an error this guard decides on, else null. waitMs null = keep OpenCode's delay. */
export function planFor(error) {
  const body = String(error?.response?.body || "");
  let bodyCode = "";
  try {
    const parsed = JSON.parse(body);
    bodyCode = parsed?.error?.code ?? parsed?.code ?? "";
  } catch { /* not JSON */ }
  const text = `${error?.message || ""}\n${body}`;
  const is = (status) => Number(error?.status) === status || Number(bodyCode) === status;
  const hint = is(503) && HINT.exec(text);
  if (hint) return { reason: hint[1], retries: HINT_RETRIES[hint[1]], waitMs: Math.min(MAX_DELAY_MS, Number(hint[2]) * 1000) };
  const capped = CAPPED_ERRORS.find(({ status, re }) => is(status) && re.test(text));
  return capped ? { reason: capped.reason, retries: 1, waitMs: null } : null;
}

export function cardFor(sessionID, { reason, tries, sinceMs }) {
  const minutes = Math.round(sinceMs / 60_000);
  const waited = minutes >= 1 ? ` على مدار ${minutes === 1 ? "دقيقة" : minutes === 2 ? "دقيقتين" : `${minutes} دقايق`}` : "";
  return {
    sessionID,
    title: "الموديل وقف مؤقتاً",
    metadata: { kind: "question", source: PLUGIN_ID, reason },
    fields: [{
      key: "q0",
      title: "الموديل وقف مؤقتاً",
      description: `${CARD_TEXT[reason]}\nجرّبت ${tries === 2 ? "مرتين" : `${tries} مرات`}${waited}. شغلك محفوظ زي ما هو.`,
      type: "string",
      options: [
        { value: "continue", label: "كمّل من مكانك", description: "يحاول تاني من آخر خطوة وقف عندها" },
        { value: "later", label: "سيبها دلوقتي", description: "تقدر تكتب «كمّل» في أي وقت، أو تغيّر الموديل" },
      ],
      custom: false,
    }],
  };
}

const unwrap = (res) => (res && typeof res === "object" && "data" in res ? res.data : res);

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const TARGET_PROVIDER = String(ctx.options?.provider || "").trim();
    if (!TARGET_PROVIDER) return log("no_provider_set", { hint: "options.provider" });
    let disposed = false;
    const stop = new AbortController();

    function onRetry(ev) {
      try {
        if (disposed || ev?.model?.providerID !== TARGET_PROVIDER || !ev.decision?.retry) return;
        // `attempt` is the number of the upcoming attempt: 2 is the first retry. It restarts on every step.
        if (!Number.isInteger(ev.attempt)) return;
        const now = Date.now(), sid = ev.sessionID ?? null, last = shared.steps.get(sid);
        const since = last && ev.attempt > last.attempt ? last.since : now;
        keep(shared.steps, sid, { attempt: ev.attempt, since });
        const plan = planFor(ev.error);
        if (!plan) return;
        const { reason, retries, waitMs } = plan, info = { reason, sessionID: sid, attempt: ev.attempt, model: ev.model.id ?? null };
        const delay = waitMs === null ? ev.decision.delay : waitMs + Math.round(Math.random() * SPREAD_MS);
        if (ev.attempt > retries + 1 || (waitMs !== null && now + delay - since > STEP_LIMIT_MS)) {
          ev.decision = { retry: false };
          keep(shared.stopped, sid, { reason, tries: ev.attempt - 1, sinceMs: now - since, at: now });
          log("retry_stopped", info);
        } else if (waitMs !== null) {
          ev.decision = { ...ev.decision, delay };
          log("retry_waits", { ...info, delayMs: delay });
        }
      } catch (err) {
        log("guard_hook_error", { sessionID: ev?.sessionID ?? null, error: String(err?.message || err) });
      }
    }

    async function showCard(sessionID, stopped) {
      const session = unwrap(await ctx.session.get({ sessionID }));
      if (!session?.id || session.parentID) return log("card_skipped", { sessionID, reason: session?.id ? "child_session" : "session_unverified" });
      const form = unwrap(await ctx.session.form.create(cardFor(sessionID, stopped)));
      if (form?.id) keep(shared.cards, form.id, { sessionID, at: Date.now() });
      log("card_shown", { sessionID, formID: form?.id ?? null, reason: stopped.reason });
    }

    async function onAnswer({ id, answer }) {
      const card = take(shared.cards, id);
      if (!card) return;
      const picked = [answer?.q0].flat()[0], { sessionID } = card;
      if (picked !== "continue" && picked !== "كمّل من مكانك") return log("card_closed", { sessionID, formID: id });
      const session = unwrap(await ctx.session.get({ sessionID }));
      if (!session?.id || Number(session.time?.busy || 0) > card.at) return log("card_late", { sessionID, formID: id });      // the owner already went on
      await ctx.session.synthetic({
        sessionID,
        description: "🔄 كمّل من مكانه",
        text: "الرد وقف بسبب عطل مؤقت في الاتصال، مش بسبب شغلك. كمّل من آخر خطوة وقفت عندها، من غير ما تعيد اللي خلص.",
        metadata: { source: PLUGIN_ID },
      });
      log("card_continued", { sessionID, formID: id });
    }

    async function listen() {
      const types = ["session.execution.failed", "form.replied", "form.cancelled"];
      for await (const ev of ctx.event.subscribe({ types, signal: stop.signal })) {
        if (disposed) return;
        const data = ev?.data || {};
        const work = ev?.type === "form.replied" ? () => onAnswer(data)
          : ev?.type === "form.cancelled" ? () => void take(shared.cards, data.id)
          : () => { const stopped = take(shared.stopped, data.sessionID); return stopped && Date.now() - stopped.at < 30_000 && showCard(data.sessionID, stopped); };
        Promise.resolve().then(work).catch((err) => log("card_error", { sessionID: data.sessionID ?? null, error: String(err?.message || err) }));
      }
    }

    try {
      await ctx.session.hook("retry", onRetry, { providerID: TARGET_PROVIDER });
      log("plugin_setup", { targetProvider: TARGET_PROVIDER, hintRetries: HINT_RETRIES, appVersion: ctx?.app?.version ?? null });
    } catch (err) {
      log("retry_hook_unavailable", { error: String(err?.message || err) });
    }
    if (typeof ctx?.event?.subscribe === "function") listen().catch((err) => { if (!disposed) log("event_stream_error", { error: String(err?.message || err) }); });
    return () => { disposed = true; stop.abort(); };
  },
};
