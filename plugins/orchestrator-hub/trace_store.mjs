// Rolling delegation trace store for orchestrator-hub.
// Tracks President -> Manager -> Worker delegation chains, models, rounds, retries, and failures.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_TRACE_ENTRIES = 120;
export const DEFAULT_TASK_ROUNDS = 5;
export const DEFAULT_MAX_ATTEMPTS = 3;

export function defaultTraceFilePath() {
  return path.join(os.homedir(), ".config", "opencode", "orchestration_trace.json");
}

export function extractModelString(obj) {
  if (!obj || typeof obj !== "object") return "";
  if (typeof obj.model === "string") {
    const s = obj.model.trim();
    return /^ses_/i.test(s) ? "" : s;
  }
  const hasNested = obj.model && typeof obj.model === "object";
  const m = hasNested ? obj.model : obj;
  const pid = String(m.providerID || m.provider || "").trim();
  const midRaw = hasNested ? (m.modelID || m.id || "") : (m.modelID || "");
  const mid = String(midRaw).trim();
  const variant = String(m.variant || "").trim();
  if (!mid || /^ses_/i.test(mid)) return "";
  if (pid) return `${pid}/${mid}${variant ? `#${variant}` : ""}`;
  return mid;
}

export function statusEmoji(status) {
  const s = String(status || "unknown").toLowerCase();
  if (s === "running" || s === "busy" || s === "retry" || s === "spawned") return "🔴";
  if (s === "finished" || s === "succeeded" || s === "done") return "✅";
  if (s === "failed" || s === "error" || s === "blocked") return "❌";
  if (s === "stopped" || s === "interrupted" || s === "cancelled") return "⏹️";
  return "🟡";
}

export function clampPositiveInt(val, fallback, min = 1, max = 50) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, Math.floor(n));
}

export function formatTraceBanner(entry) {
  if (!entry || typeof entry !== "object") return "";
  const icon = statusEmoji(entry.status);
  const fromPart = entry.parentAgent
    ? `${entry.parentAgent}${entry.parentModel ? ` (${entry.parentModel})` : ""}`
    : "المالك/الرئيس";
  const toPart = `${entry.agent || "subagent"}${entry.model ? ` (${entry.model})` : ""}`;
  const roundPart = entry.round ? ` | جولة ${entry.round}/${entry.maxRounds || DEFAULT_TASK_ROUNDS}` : "";
  const attemptPart = entry.attempt && entry.attempt > 1 ? ` | محاولة ${entry.attempt}/${entry.maxAttempts || DEFAULT_MAX_ATTEMPTS}` : "";
  const rolePart = entry.roleLabel ? ` | ${entry.roleLabel}` : "";
  const errPart = entry.lastError ? ` | سبب: ${String(entry.lastError).slice(0, 120)}` : "";
  const sidShort = entry.sessionID ? ` [${entry.sessionID.slice(0, 14)}]` : "";
  return `${icon} [مسار التفويض] ${fromPart} ⬅ ${toPart}${rolePart}${roundPart}${attemptPart} | حالة: ${entry.status || "running"}${sidShort}${errPart}`;
}

export function createTraceStore({
  filePath = defaultTraceFilePath(),
  maxEntries = DEFAULT_MAX_TRACE_ENTRIES,
  shared = null,
} = {}) {
  const host = shared || (globalThis.__orchestratorHubTrace = globalThis.__orchestratorHubTrace || {});
  if (!(host.entries instanceof Map)) {
    host.entries = new Map();
    try {
      if (filePath && fs.existsSync(filePath)) {
        const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (Array.isArray(raw)) {
          for (const item of raw.slice(-maxEntries)) {
            if (item && typeof item.sessionID === "string" && item.sessionID) {
              const cleaned = { ...item };
              if (/^ses_/i.test(String(cleaned.model || ""))) cleaned.model = "";
              if (/^ses_/i.test(String(cleaned.parentModel || ""))) cleaned.parentModel = "";
              host.entries.set(cleaned.sessionID, cleaned);
            }
          }
        }
      }
    } catch {
      // ignore corrupt or missing cache
    }
  }

  function persist() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const arr = Array.from(host.entries.values()).slice(-maxEntries);
      fs.writeFileSync(filePath, JSON.stringify(arr, null, 2), "utf8");
    } catch {
      // non-fatal
    }
  }

  function upsert(sessionID, patch = {}) {
    const sid = String(sessionID || "").trim();
    if (!sid) return null;
    const prev = host.entries.get(sid) || {
      sessionID: sid,
      startedAt: Date.now(),
    };
    const next = {
      ...prev,
      ...patch,
      sessionID: sid,
      updatedAt: Date.now(),
    };
    host.entries.delete(sid);
    host.entries.set(sid, next);
    while (host.entries.size > maxEntries) {
      const oldest = host.entries.keys().next().value;
      host.entries.delete(oldest);
    }
    persist();
    return next;
  }

  function get(sessionID) {
    return host.entries.get(String(sessionID || "").trim()) || null;
  }

  function list({ rootID = "", onlyActive = false, limit = 30 } = {}) {
    const all = Array.from(host.entries.values());
    const byId = new Map(all.map((e) => [e.sessionID, e]));
    let filtered = all;
    if (rootID) {
      filtered = all.filter((e) => {
        if (e.sessionID === rootID || e.rootID === rootID || e.parentID === rootID) return true;
        let cur = e.parentID ? byId.get(e.parentID) : null;
        let depth = 0;
        while (cur && depth < 6) {
          if (cur.sessionID === rootID || cur.parentID === rootID || cur.rootID === rootID) return true;
          cur = cur.parentID ? byId.get(cur.parentID) : null;
          depth += 1;
        }
        return false;
      });
    }
    if (onlyActive) {
      filtered = filtered.filter((e) => ["running", "busy", "retry", "spawned"].includes(String(e.status || "").toLowerCase()));
    }
    return filtered.slice(-Math.max(1, Math.min(100, Number(limit || 30))));
  }

  function formatTree({ rootID = "", onlyActive = false, limit = 25 } = {}) {
    const rows = list({ rootID, onlyActive, limit });
    if (rows.length === 0) {
      return "🟡 لا توجد استدعاءات وكلاء مسجّلة حتى الآن في مسار التفويض.";
    }
    const activeRows = rows.filter((r) => ["running", "busy", "retry", "spawned"].includes(String(r.status || "").toLowerCase()));
    const failedRows = rows.filter((r) => ["failed", "error", "blocked"].includes(String(r.status || "").toLowerCase()));
    const lines = [
      `🔴 مسار التفويض الحي (الإجمالي: ${rows.length} | شغّال: ${activeRows.length} | متوقف/فاشل: ${failedRows.length}):`,
      ...rows.map((r) => `- ${formatTraceBanner(r)}`),
    ];
    return lines.join("\n");
  }

  return { upsert, get, list, formatTree, extractModelString };
}
