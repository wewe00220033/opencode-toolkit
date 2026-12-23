// OpenCode Server v2 Plugin: orchestrator-hub
// Zero-conflict design: NO session.idle / experimental.idle hook (never collides with universal-task-loop or provider guards).
// Exposes four model-facing tools under namespace "orchestrator":
//   - orchestrator_models : reads live Manage-models visibility state (WAL-safe, zero secrets)
//   - orchestrator_spawn  : child session dispatcher with anti-refusal file context, & live trace
//   - orchestrator_trace  : live President -> Manager -> Worker delegation & model audit banner
//   - orchestrator_preset : saves/recalls flexible team presets & smart suggestions between tasks
import fs from "node:fs";
import path from "node:path";
import { getVisibleModels } from "./visible_models.mjs";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_TASK_ROUNDS,
  clampPositiveInt,
  createTraceStore,
  extractModelString,
  formatTraceBanner,
} from "./trace_store.mjs";
import {
  createTeamMemoryStore,
  formatPresetSummary,
  suggestTeamPreset,
} from "./team_memory.mjs";
import {
  createDiscoveryMemoryStore,
  probeLiveLocalPorts,
  scanInstalledCapabilities,
} from "./discover_registry.mjs";
import {
  createLeaseGuard,
  inspectShellTarget,
} from "./lease_guard.mjs";
import {
  cleanupWorktree,
  createWorktree,
  inspectWorktree,
  listWorktrees,
} from "./worktree_guard.mjs";
import { HUB, sameModel } from "./hub_config.mjs";

export const PLUGIN_ID = "orchestrator-hub";
export const PLUGIN_BUILD_ID = "v2.7-2026-12-22";
const CHILD_POLL_INTERVAL_MS = 1200;
const DEFAULT_SPAWN_WAIT_TIMEOUT_MS = 180_000;
const MAX_ATTACH_FILES = 6;
const MAX_FILE_BYTES = 12 * 1024;
const MAX_TOTAL_ATTACH_BYTES = 40 * 1024;
const MAX_CHILD_SUMMARY_CHARS = 2400;
export const MODELS_REPEAT_WINDOW_MS = 120_000;
const modelsRepeatCache = new Map();

// v2.6: code-side repeat guard for orchestrator_models. The system-prompt rule alone did not stop
// identical back-to-back calls (e.g. 4 calls in 22s in one session on 2026-12-20). A repeat with the
// same filter and an unchanged visible-model fingerprint inside the window gets a short reply that
// still lists every full_id, so nothing the model needs is withheld.
export function checkModelsRepeat(cache, key, fingerprint, nowMs, windowMs = MODELS_REPEAT_WINDOW_MS) {
  const prev = cache.get(key);
  cache.set(key, { at: nowMs, fingerprint });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  if (!prev || prev.fingerprint !== fingerprint) return { repeat: false };
  const ageMs = nowMs - prev.at;
  return ageMs >= 0 && ageMs <= windowMs ? { repeat: true, ageMs } : { repeat: false };
}

export function formatModelsRepeatNotice(res, ageMs) {
  const ids = [];
  for (const pinfo of Object.values(res?.visible_by_provider || {})) {
    for (const m of pinfo?.models || []) if (m?.full_id) ids.push(m.full_id);
  }
  return (
    `[orchestrator_models: same result as your call ${Math.round(ageMs / 1000)}s ago — nothing changed. ` +
    `Reuse it and do not call orchestrator_models again this turn.]\n` +
    `Visible full_ids (${ids.length}): ${ids.join(", ")}`
  );
}

function loadModelCapabilities() {
  try {
    const capPath = path.join(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
      "model_capabilities.json",
    );
    const raw = JSON.parse(fs.readFileSync(capPath, "utf8"));
    return raw && typeof raw === "object" ? raw : { models: {}, core_four_team: [] };
  } catch {
    return { models: {}, core_four_team: [] };
  }
}

export function buildHonestAntiRefusalHeader(agentName, providerID, modelID) {
  const ag = String(agentName || "").trim().toLowerCase();
  const modelKey = `${String(providerID || "")}/${String(modelID || "")}`.toLowerCase();
  const isReadOnlyRole = /(?:review|critic|audit|research|explore|plan)/.test(ag) && !/(?:exec|build|write)/.test(ag);
  const isManagerRole = ag === "council-manager" || ag === "orchestrator";
  const isFallbackOrch = isManagerRole && sameModel(modelKey, HUB.fallbackModel);
  const isPrimaryOrch = isManagerRole && isPrimaryModel(providerID, modelID);
  const focusHint = isPrimaryModel(providerID, modelID) || ag.startsWith("council-")
    ? (isReadOnlyRole
        ? " [READ-ONLY RULE: keep inspection focused (<=3 files, <=180s) and return concise evidence-backed findings.]"
        : " [EXECUTION RULE: keep context focused (<=3 files, <=180s). Use only your declared tools; prefer `apply_patch` / `patch` when declared.]")
    : "";
  const rolePolicy = isFallbackOrch
    ? " [ROLE RULE — DELEGATION-ONLY: You MUST NOT call edit/write/apply_patch directly. Delegate ALL file/code edits to a sub-agent executor and ALL reviews to a sub-agent reviewer. Falling back to this model requires asking the owner first.]"
    : isPrimaryOrch
      ? " [PRIMARY ORCHESTRATOR: You are the owner's primary orchestrator model. If unavailable/blocked, ask the owner before falling back to another model.]"
      : "";
  if (isReadOnlyRole) {
    return `[WORKSPACE ACCESS CONFIRMED: You are running locally inside OpenCode with read-only inspection tools (use only your declared tools such as read/glob/grep, plus any attached context below). Never claim lack of file access.${focusHint}]\n\n`;
  }
  if (isManagerRole) {
    return `[WORKSPACE ACCESS CONFIRMED: You are running locally inside OpenCode with inspection and delegation tools (use only your declared tools such as orchestrator_spawn/read/glob/grep). Always pass full providerID + modelID (e.g. my-proxy/acme/main-model). Never claim lack of access.${rolePolicy}${focusHint}]\n\n`;
  }
  return `[WORKSPACE ACCESS CONFIRMED: You are running locally inside OpenCode with your declared workspace tools (plus any attached context below). Never claim lack of file access; use declared tools directly.${focusHint}]\n\n`;
}

function extractLastAssistantSummary(rawCtx, maxChars = MAX_CHILD_SUMMARY_CHARS) {
  const msgs = Array.isArray(rawCtx) ? rawCtx : (Array.isArray(rawCtx?.data) ? rawCtx.data : []);
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || (m.type !== "assistant" && m.role !== "assistant")) continue;
    let txt = "";
    if (typeof m.text === "string" && m.text.trim()) {
      txt = m.text.trim();
    } else if (Array.isArray(m.content)) {
      txt = m.content
        .filter((p) => p && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim();
    } else if (typeof m.content === "string" && m.content.trim()) {
      txt = m.content.trim();
    }
    if (txt) {
      return txt.length > maxChars
        ? `${txt.slice(0, maxChars - 80)}\n...[truncated ${txt.length - maxChars} chars]`
        : txt;
    }
  }
  return "";
}

function isSensitiveConfigOrEnv(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base.includes("opencode.json")) return true;
  if ((base === ".env" || base.startsWith(".env.")) && base !== ".env.example") return true;
  return false;
}

function loadAttachedSnippets(attachFiles, baseDir) {
  if (!Array.isArray(attachFiles) || attachFiles.length === 0) {
    return { textBlock: "", attached: [], skipped: [] };
  }
  const root = baseDir || process.cwd();
  const attached = [];
  const skipped = [];
  const chunks = [];
  let totalBytes = 0;

  for (const rawItem of attachFiles.slice(0, MAX_ATTACH_FILES)) {
    const rel = String(rawItem || "").trim();
    if (!rel) continue;
    const abs = path.isAbsolute(rel) ? path.normalize(rel) : path.resolve(root, rel);
    if (isSensitiveConfigOrEnv(abs)) {
      skipped.push({ file: rel, reason: "blocked_sensitive_file" });
      continue;
    }
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) {
        skipped.push({ file: rel, reason: "not_a_file" });
        continue;
      }
      const rawBuf = fs.readFileSync(abs);
      const sliceBytes = Math.min(rawBuf.length, MAX_FILE_BYTES, Math.max(0, MAX_TOTAL_ATTACH_BYTES - totalBytes));
      if (sliceBytes <= 0) {
        skipped.push({ file: rel, reason: "attachment_budget_exceeded" });
        continue;
      }
      const snippet = rawBuf.subarray(0, sliceBytes).toString("utf8");
      const truncated = rawBuf.length > sliceBytes;
      totalBytes += sliceBytes;
      attached.push({ file: abs, bytes: sliceBytes, truncated });
      chunks.push(
        `--- FILE: ${abs}${truncated ? " (truncated)" : ""} ---\n${snippet}`
      );
    } catch (err) {
      skipped.push({ file: rel, reason: String(err?.message || err) });
    }
  }

  const textBlock = chunks.length > 0
    ? `\n\n[LOCAL WORKSPACE FILE CONTEXT — ATTACHED DIRECTLY BY ORCHESTRATOR]\n${chunks.join("\n\n")}`
    : "";
  return { textBlock, attached, skipped };
}

function resolveVisibleModelObj(input) {
  const rawMid = String(input.modelID || "").trim();
  const rawPid = String(input.providerID || "").trim();
  const vis = getVisibleModels();

  // Case 1: both provided and exact match exists
  if (rawPid && rawMid) {
    const exact = vis.visible_by_provider?.[rawPid]?.models?.find((m) => m.modelID === rawMid);
    if (exact) {
      return {
        modelObj: { providerID: rawPid, id: rawMid, ...(input.variant ? { variant: String(input.variant).trim() } : {}) },
        visibilityStatus: "visible",
      };
    }
    // Auto-recover if full_id was mistakenly passed inside modelID (e.g. "my-proxy/acme/main-model")
    if (rawMid.startsWith(`${rawPid}/`)) {
      const stripped = rawMid.slice(rawPid.length + 1);
      const matchStripped = vis.visible_by_provider?.[rawPid]?.models?.find((m) => m.modelID === stripped);
      if (matchStripped) {
        return {
          modelObj: { providerID: rawPid, id: stripped, ...(input.variant ? { variant: String(input.variant).trim() } : {}) },
          visibilityStatus: "visible_auto_stripped",
        };
      }
    }
  }

  // Case 2: modelID provided without providerID (or wrong prefix like "acme/main-model")
  if (rawMid) {
    for (const [pid, pinfo] of Object.entries(vis.visible_by_provider || {})) {
      const hit = pinfo?.models?.find((m) => m.modelID === rawMid || m.full_id === rawMid);
      if (hit) {
        return {
          modelObj: { providerID: pid, id: hit.modelID, ...(input.variant ? { variant: String(input.variant).trim() } : {}) },
          visibilityStatus: rawPid && rawPid !== pid ? `visible_auto_resolved:${rawPid}->${pid}` : "visible_auto_resolved",
        };
      }
    }
  }

  if (rawPid && rawMid) {
    return {
      modelObj: { providerID: rawPid, id: rawMid, ...(input.variant ? { variant: String(input.variant).trim() } : {}) },
      visibilityStatus: `warning_hidden_or_unlisted:${rawPid}/${rawMid}`,
    };
  }
  return { modelObj: undefined, visibilityStatus: "agent_default" };
}

function formatModelsSummary(res) {
  const caps = loadModelCapabilities();
  const capMap = caps.models || {};
  const lines = [
    `Visible Models: ${res.visible_count} | Hidden: ${res.hidden_count} | Disabled Providers: ${res.disabled_providers.join(", ") || "none"} | WAL Snapshot: ${res.wal_snapshot_used}`,
    `IMPORTANT: Always pass BOTH providerID and modelID (or exact full_id like "my-proxy/acme/main-model") to orchestrator_spawn / subagent — never drop the provider prefix.`,
  ];
  const visibleIds = new Set();
  for (const pinfo of Object.values(res.visible_by_provider || {})) {
    for (const m of pinfo?.models || []) visibleIds.add(m.full_id);
  }
  const activeCoreFour = (caps.core_four_team || []).filter((id) => visibleIds.has(id));
  if (activeCoreFour.length > 0) {
    lines.push(`Core 4-Model Team (visible now): ${activeCoreFour.join(" | ")}`);
  }
  for (const [pid, pinfo] of Object.entries(res.visible_by_provider || {})) {
    lines.push(`\n[${pid}] ${pinfo.provider_name} (${pinfo.count}):`);
    for (const m of pinfo.models) {
      const varTag = m.variant ? ` #${m.variant}` : "";
      const favTag = m.favorite ? " ★" : "";
      const cap = capMap[m.full_id];
      const capTag = cap ? ` | roles=[${(cap.roles || []).join(",")}] conc<=${cap.max_safe_concurrency || 1} | ${cap.strengths}` : "";
      lines.push(`- ${m.full_id}${varTag} :: ${m.name}${favTag}${capTag}`);
    }
  }
  return lines.join("\n");
}

function isPrimaryModel(providerID, modelID) {
  return sameModel(`${String(providerID || "")}/${String(modelID || "")}`, HUB.defaultModel);
}

function unwrapSessionList(raw) {
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.data)) return raw.data;
  if (Array.isArray(raw?.sessions)) return raw.sessions;
  return [];
}

function getAgentDefaultModel(agentName) {
  const name = String(agentName || "").trim();
  if (!name) return "";
  try {
    const cfgPath = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "opencode.json");
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const m = raw?.agents?.[name]?.model;
    return typeof m === "string" ? m.trim() : "";
  } catch {
    return "";
  }
}

function resolveRootId(sessionID, byId, fallbackRoot = "") {
  let cur = byId.get(sessionID);
  let lastValid = "";
  let depth = 0;
  while (cur?.parentID && depth < 8) {
    lastValid = cur.parentID;
    cur = byId.get(cur.parentID);
    depth += 1;
  }
  if (lastValid) return lastValid;
  if (fallbackRoot && /^ses_/i.test(fallbackRoot)) return fallbackRoot;
  return sessionID;
}

function sleepMs(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(t);
      resolve();
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function classifyRawStatus(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (["succeeded", "finished", "completed", "done", "idle", "ready", "ok"].includes(s)) return "finished";
  if (["failed", "error", "errored", "aborted", "cancelled", "canceled", "stopped", "interrupted", "blocked"].includes(s)) return "failed";
  if (["running", "busy", "retry", "pending", "queued", "in_progress", "active", "spawned"].includes(s)) return "running";
  return "unknown";
}

function hasCompletedAssistantTurn(rawCtx) {
  const msgs = Array.isArray(rawCtx) ? rawCtx : (Array.isArray(rawCtx?.data) ? rawCtx.data : []);
  if (!msgs.length) return { complete: false, running: false, failed: false, error: "" };
  const last = msgs[msgs.length - 1];
  const role = String(last?.role || last?.type || "").toLowerCase();
  if (role === "idle") {
    const oc = classifyRawStatus(last?.outcome || last?.status);
    if (oc === "failed") {
      return { complete: false, running: false, failed: true, error: String(last?.error || last?.outcome || "idle_failed") };
    }
    const prevAsst = [...msgs].reverse().find((m) => String(m?.role || m?.type || "").toLowerCase() === "assistant");
    const txt = prevAsst ? extractLastAssistantSummary([prevAsst], MAX_CHILD_SUMMARY_CHARS) : "";
    return { complete: true, running: false, failed: false, error: "", idleSummary: txt };
  }
  if (role !== "assistant") {
    return { complete: false, running: true, failed: false, error: "" };
  }
  const st = String(last?.finish || last?.rawFinish || last?.info?.finish || last?.status || last?.state || last?.finishReason || last?.stop_reason || "").toLowerCase();
  if (Array.isArray(last?.parts) && last.parts.some((p) => p && (p.type === "tool" || p.type === "tool-call" || p.type === "tool_use"))) {
    return { complete: false, running: true, failed: false, error: "" };
  }
  if (["streaming", "in_progress", "running", "pending", "tool-calls", "tool_calls", "tool_use"].includes(st)) {
    return { complete: false, running: true, failed: false, error: "" };
  }
  if (Array.isArray(last?.content)) {
    const hasPendingTool = last.content.some(
      (p) => p && (p.type === "tool-call" || p.type === "tool_use") && !p.result && p.status === "running",
    );
    if (hasPendingTool) return { complete: false, running: true, failed: false, error: "" };
  }
  if (last?.error) {
    return {
      complete: false,
      running: false,
      failed: true,
      error: String(last.error?.message || last.error),
    };
  }
  const txt = extractLastAssistantSummary([last], MAX_CHILD_SUMMARY_CHARS);
  if (txt && (st === "stop" || st === "end_turn" || st === "completed" || st === "finished" || st === "")) {
    return { complete: true, running: false, failed: false, error: "" };
  }
  return { complete: false, running: false, failed: false, error: "" };
}

function withDeadlineTimeout(promise, remainingMs, fallbackVal) {
  const budget = Math.max(150, Number(remainingMs) || 1000);
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackVal), budget);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function waitForChildSettlement(
  ctx,
  childID,
  traceStore,
  timeoutMs = DEFAULT_SPAWN_WAIT_TIMEOUT_MS,
  { pollIntervalMs = CHILD_POLL_INTERVAL_MS, maxSummaryChars = MAX_CHILD_SUMMARY_CHARS, signal } = {},
) {
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || DEFAULT_SPAWN_WAIT_TIMEOUT_MS);
  let lastSummary = "";
  let lastError = "";
  const rem = () => Math.max(150, deadline - Date.now());

  while (Date.now() <= deadline) {
    if (signal?.aborted) {
      lastError = "caller_aborted";
      if (traceStore) traceStore.upsert(childID, { status: "aborted_wait", lastError });
      return { status: "caller_aborted", child_summary: lastSummary, error: lastError };
    }

    let subStatus = "unknown";
    if (typeof ctx?.subagent?.list === "function") {
      try {
        const rawSub = await withDeadlineTimeout(ctx.subagent.list(), rem(), null);
        const list = unwrapSessionList(rawSub);
        const hit = list.find((x) => (x?.id || x?.sessionID) === childID);
        if (hit) {
          subStatus = classifyRawStatus(hit.status?.type || hit.status || hit.state || hit.outcome);
          if (hit.error) lastError = String(hit.error?.message || hit.error);
        }
      } catch {
        // optional runtime surface
      }
    }

    let sessStatus = "unknown";
    if (typeof ctx?.session?.get === "function") {
      try {
        const rawS = await withDeadlineTimeout(ctx.session.get({ sessionID: childID }), rem(), null);
        const sObj = rawS?.data ?? rawS;
        if (sObj) {
          sessStatus = classifyRawStatus(sObj.status?.type || sObj.status || sObj.state || sObj.outcome);
          if ((sObj.time_busy || sObj.time?.busy) && !sObj.time_idle && !sObj.time?.idle && !sObj.error) {
            sessStatus = "running";
          }
          if (sObj.error) lastError = String(sObj.error?.message || sObj.error);
        }
      } catch {
        // ignore transient session.get error
      }
    }

    let ctxCheck = { complete: false, running: false, failed: false, error: "" };
    if (typeof ctx?.session?.context === "function") {
      try {
        const rawCtx = await withDeadlineTimeout(ctx.session.context({ sessionID: childID }), rem(), null);
        if (rawCtx) {
          lastSummary = extractLastAssistantSummary(rawCtx, maxSummaryChars) || lastSummary;
          ctxCheck = hasCompletedAssistantTurn(rawCtx);
          if (ctxCheck.error) lastError = ctxCheck.error;
        }
      } catch {
        // ignore transient context read error
      }
    }

    if (signal?.aborted) {
      lastError = "caller_aborted";
      if (traceStore) traceStore.upsert(childID, { status: "aborted_wait", lastError });
      return { status: "caller_aborted", child_summary: lastSummary, error: lastError };
    }

    const traceEntry = traceStore?.get?.(childID);
    const traceStatus = classifyRawStatus(traceEntry?.status);
    if (traceEntry?.lastError && !lastError) lastError = traceEntry.lastError;

    if (subStatus === "failed" || sessStatus === "failed" || ctxCheck.failed || traceStatus === "failed") {
      const errOut = lastError || "child_execution_failed";
      if (traceStore) traceStore.upsert(childID, { status: "failed", lastError: errOut });
      return { status: "failed", child_summary: lastSummary, error: errOut };
    }

    const explicitlyRunning = subStatus === "running" || sessStatus === "running" || ctxCheck.running;
    const explicitlyFinished = subStatus === "finished" || sessStatus === "finished" || traceStatus === "finished";

    if (!explicitlyRunning && (explicitlyFinished || (ctxCheck.complete && Boolean(lastSummary)))) {
      if (typeof ctx?.session?.context === "function" && !lastSummary) {
        try {
          lastSummary = extractLastAssistantSummary(await ctx.session.context({ sessionID: childID }), maxSummaryChars);
        } catch {
          // ignore
        }
      }
      if (traceStore) traceStore.upsert(childID, { status: "finished", lastError: "" });
      return { status: "finished", child_summary: lastSummary, error: "" };
    }

    if (Date.now() + pollIntervalMs > deadline) break;
    await sleepMs(pollIntervalMs, signal);
  }

  const timeoutErr = `timed_out_after_${timeoutMs}ms`;
  if (traceStore) traceStore.upsert(childID, { status: "timed_out", lastError: timeoutErr });
  return { status: "timed_out", child_summary: lastSummary, error: timeoutErr };
}

// orchestrator_spawn_batch keeps the parent context small. Workers write their full report to
// their own output_file and return a short summary; everything one batch returns stays under BATCH_MAX_RESULT_CHARS.
export const BATCH_MAX_RESULT_CHARS = 12_000;
export const BATCH_CHILD_SUMMARY_CHARS = 500;
const BATCH_MAX_CONCURRENCY = 8; // keep below your provider limit
const BATCH_INTERRUPT_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_FILE_CHARS = 260;
const defaultCut = HUB.defaultModel.indexOf("/");
export const BATCH_DEFAULT_MODEL = Object.freeze({ providerID: HUB.defaultModel.slice(0, Math.max(0, defaultCut)), id: HUB.defaultModel.slice(defaultCut + 1) });

function clipText(value, maxChars) {
  const s = String(value ?? "").trim();
  if (s.length <= maxChars) return s;
  if (maxChars < 2) return "";
  return `${s.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

// Same file, same key: resolves links in the existing part of the path and ignores case on Windows.
function outputFileKey(absPath) {
  let existing = absPath;
  const missing = [];
  for (;;) {
    try {
      existing = fs.realpathSync.native(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const full = path.join(existing, ...missing);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function resolveOutputFile(raw, baseDir) {
  if (raw === undefined || raw === null) return { file: "" };
  const text = String(raw).trim();
  if (!text) return { error: "output_file is empty" };
  if (!path.isAbsolute(text) && !baseDir) return { error: "output_file must be an absolute path (session directory is unknown)" };
  let file = path.resolve(baseDir || path.sep, text);
  if (process.platform === "win32") {
    // Windows drops trailing dots and spaces, so "a.md." and "a.md" are one file; ":" after the drive is a hidden stream.
    file = file.split(path.sep).map((seg) => seg.replace(/[. ]+$/, "")).join(path.sep);
    if (file.slice(2).includes(":")) return { error: "output_file contains an invalid ':'" };
  }
  if (file.length > MAX_OUTPUT_FILE_CHARS) return { error: `output_file is longer than ${MAX_OUTPUT_FILE_CHARS} characters` };
  if (isSensitiveConfigOrEnv(file)) return { error: "output_file points to a protected config or .env file" };
  if (statFile(file)?.isDirectory()) return { error: "output_file is a directory" };
  return { file, key: outputFileKey(file) };
}

function statFile(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

// Workers run on the default model unless the caller names another provider in providerID. There is no automatic switch.
function resolveBatchModel(item) {
  const pid = String(item?.providerID || "").trim();
  const mid = String(item?.modelID || "").trim();
  const variant = String(item?.variant || "").trim();
  const make = (providerID, id, visibilityStatus) => ({ modelObj: { providerID, id, ...(variant ? { variant } : {}) }, visibilityStatus });
  const { providerID: defPid, id: defId } = BATCH_DEFAULT_MODEL;
  if (!defId && !(pid && mid)) return { error: "no default model: set defaultModel in config.json, or pass providerID and modelID" };
  if (!mid) {
    if (pid && pid !== defPid) return { error: `modelID is required with providerID "${pid}"` };
    return make(defPid, defId, "default_model");
  }
  if (!pid) {
    const bare = mid.startsWith(`${defPid}/`) ? mid.slice(defPid.length + 1) : mid;
    if (bare === defId || defId.endsWith(`/${bare}`)) return make(defPid, defId, "default_model");
    if (getVisibleModels().visible_by_provider?.[defPid]?.models?.some((m) => m.modelID === bare)) return make(defPid, bare, "visible");
    return { error: `modelID "${mid}" is not a ${defPid} model; pass providerID explicitly to use another provider` };
  }
  const found = resolveVisibleModelObj(item);
  if (found.modelObj.providerID !== pid && found.modelObj.providerID !== defPid) {
    return make(pid, mid, `warning_hidden_or_unlisted:${pid}/${mid}`);
  }
  return found;
}

// Checks the whole batch before any child session exists, so a bad request starts nothing.
export function prepareBatchTasks(tasks, baseDir) {
  const prepared = [];
  const errors = [];
  const owners = new Map();
  tasks.forEach((item, idx) => {
    const out = resolveOutputFile(item?.output_file, baseDir);
    const model = resolveBatchModel(item);
    for (const error of [out.error, model.error]) if (error) errors.push(`task #${idx + 1}: ${error}`);
    if (out.key) {
      if (owners.has(out.key)) errors.push(`tasks #${owners.get(out.key) + 1} and #${idx + 1} share the same output_file: ${out.file}`);
      else owners.set(out.key, idx);
    }
    prepared.push({ outputFile: out.file || "", modelObj: model.modelObj, visibilityStatus: model.visibilityStatus });
  });
  return { prepared, errors };
}

function outputFileContract(file) {
  if (!file) return "";
  return (
    `\n\n[OUTPUT FILE CONTRACT: Write your full detailed report to exactly this file and create or change no other file: ${file}\n` +
    "Use the file tool you have: `write`, or `patch` with one `*** Add File: <that path>` block. Save findings early so a timeout does not lose them.\n" +
    "Your final reply must be only a 2-5 line summary plus that path. Do not paste the report into the reply.]"
  );
}

function describeOutputFile(file, before) {
  if (!file) return {};
  const st = statFile(file);
  const exists = Boolean(st?.isFile());
  const unchanged = exists && Boolean(before) && before.size === st.size && before.mtimeMs === st.mtimeMs;
  return {
    output_file: file,
    output_file_exists: exists,
    output_file_bytes: exists ? st.size : 0,
    ...(unchanged ? { output_file_unchanged: true } : {}), // it was there before this worker, which did not touch it
  };
}

function formatBatchLines(header, results) {
  const lines = [header];
  for (const r of results) {
    lines.push(`- [#${r.index + 1}] ${r.agent} (${r.model}) -> ${r.status}${r.sessionID ? ` [${r.sessionID}]` : ""}${r.error ? ` err=${r.error}` : ""}`);
    if (r.output_file) {
      const state = r.output_file_exists === undefined
        ? "not checked in detach mode"
        : !r.output_file_exists
          ? "NOT WRITTEN"
          : `${r.output_file_bytes} bytes${r.output_file_unchanged ? ", OLD FILE: not updated by this worker" : ""}`;
      lines.push(`  File: ${r.output_file} (${state})`);
    }
    if (r.child_summary) lines.push(`  Summary: ${r.child_summary}`);
  }
  return lines.join("\n");
}

// The model reads `content`; `output` is stored with the call. The limit covers both together.
export function fitBatchResult(header, output) {
  const base = output.results.map((r) => ({
    ...r,
    agent: clipText(r.agent, 80),
    model: clipText(r.model, 120),
    ...(r.visibilityStatus ? { visibilityStatus: clipText(r.visibilityStatus, 120) } : {}),
    ...(r.error ? { error: clipText(r.error, 200) } : {}),
    ...(r.interrupt_error ? { interrupt_error: clipText(r.interrupt_error, 120) } : {}),
  }));
  let content = "";
  let fitted = output;
  for (const cap of [BATCH_CHILD_SUMMARY_CHARS, 400, 300, 200, 100, 0]) {
    const results = base.map((r) => (r.child_summary === undefined ? r : { ...r, child_summary: clipText(r.child_summary, cap) }));
    content = formatBatchLines(header, results);
    fitted = { ...output, results };
    if (content.length + JSON.stringify(fitted).length <= BATCH_MAX_RESULT_CHARS) return { content, output: fitted };
  }
  return { content: clipText(content, Math.max(200, BATCH_MAX_RESULT_CHARS - JSON.stringify(fitted).length)), output: fitted };
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    let disposed = false;
    const setupDir = ctx?.location?.directory || ctx?.location?.project?.directory || "";
    const traceStore = createTraceStore();
    const memoryStore = createTeamMemoryStore();
    const discoveryStore = createDiscoveryMemoryStore();
    const leaseGuard = createLeaseGuard();
    const runtimeHookCapabilities = {
      tool_execute_before_supported: false,
      editor_methods: [],
      session_hook_supported: typeof ctx?.session?.hook === "function",
      note: "OpenCode Server v2 ctx.tool.transform exposes namespace/add only (no tool.execute.before interceptor for built-in edit/write/shell); leaseGuard is enforced in orchestrator_lease, orchestrator_spawn, and orchestrator_spawn_batch.",
    };

    const shared = (globalThis.__orchestratorHubShared = globalThis.__orchestratorHubShared || {
      subscribers: new Map(),
      eventOwner: null,
    });
    const instanceToken = Symbol("orchestrator-hub-instance");
    const abortController = new AbortController();

    async function enrichFromSession(sessionID, fallbackStatus = null, errMsg = "") {
      if (!sessionID) return;
      const existing = traceStore.get(sessionID);
      let sObj = null;
      if (typeof ctx?.session?.get === "function") {
        try {
          const raw = await ctx.session.get({ sessionID });
          sObj = raw?.data ?? raw;
        } catch {
          // ignore transient read failure
        }
      }
      const parentID = sObj?.parentID || existing?.parentID || null;
      if (!parentID && !existing) return; // track hierarchy children & traced sessions
      let parentObj = null;
      if (parentID && (!existing?.parentAgent || !existing?.parentModel) && typeof ctx?.session?.get === "function") {
        try {
          const rawP = await ctx.session.get({ sessionID: parentID });
          parentObj = rawP?.data ?? rawP;
        } catch {
          // non-fatal
        }
      }
      const agentName = sObj?.agent || existing?.agent || "subagent";
      const modelStr = extractModelString(sObj) || existing?.model || getAgentDefaultModel(agentName);
      const parentAgentName = existing?.parentAgent || parentObj?.agent || (parentID ? "orchestrator" : "");
      const parentModelStr = extractModelString(parentObj) || (existing?.parentModel && !/^ses_/i.test(existing.parentModel) ? existing.parentModel : "") || getAgentDefaultModel(parentAgentName);
      traceStore.upsert(sessionID, {
        parentID,
        rootID: existing?.rootID || parentObj?.parentID || parentID,
        agent: agentName,
        model: modelStr || "",
        parentAgent: parentAgentName,
        parentModel: parentModelStr || "",
        status: fallbackStatus || existing?.status || "running",
        lastError: errMsg || (fallbackStatus === "finished" ? "" : existing?.lastError || ""),
      });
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

    if (typeof ctx?.event?.subscribe === "function") {
      const EVENT_TYPES = [
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.status",
      ];
      const startEventLoop = () => {
        if (disposed || shared.eventOwner) return;
        shared.eventOwner = instanceToken;
        (async () => {
          try {
            const stream = ctx.event.subscribe({
              types: EVENT_TYPES,
              signal: abortController.signal,
            });
            for await (const ev of stream) {
              if (disposed) break;
              const sid = ev?.data?.sessionID || ev?.sessionID;
              if (!sid) continue;
              if (ev.type === "session.execution.started") {
                await enrichFromSession(sid, "running");
              } else if (ev.type === "session.execution.succeeded") {
                await enrichFromSession(sid, "finished");
              } else if (ev.type === "session.execution.failed") {
                const err = ev?.data?.error?.message || ev?.data?.error || ev?.data?.message || "execution_failed";
                await enrichFromSession(sid, "failed", String(err));
              } else if (ev.type === "session.execution.interrupted") {
                await enrichFromSession(sid, "stopped", "interrupted");
              } else if (ev.type === "session.status") {
                const st = ev?.data?.status?.type;
                if (st === "busy" || st === "retry") {
                  await enrichFromSession(sid, st);
                }
              }
            }
          } catch {
            // non-fatal stream exit
          } finally {
            if (shared.eventOwner === instanceToken) {
              shared.eventOwner = null;
              promoteNextSubscriber();
            }
          }
        })();
      };
      shared.subscribers.set(instanceToken, {
        isDisposed: () => disposed,
        start: startEventLoop,
      });
      if (!shared.eventOwner) startEventLoop();
    }

    const toolsRegistration = await ctx.tool.transform((editor) => {
      runtimeHookCapabilities.editor_methods = Object.keys(editor || {}).filter((k) => typeof editor[k] === "function");
      runtimeHookCapabilities.tool_execute_before_supported = typeof editor?.wrap === "function" || typeof editor?.intercept === "function" || typeof editor?.beforeExecute === "function";

      editor.namespace({
        name: "orchestrator",
        description: "Inspect visible Manage-models list, manage atomic workspace leases, spawn anti-refusal subagents, and view live delegation traces.",
      });

      editor.add({
        name: "lease",
        options: { namespace: "orchestrator", codemode: false },
        description:
          "Atomic workspace/config lease lock, monotonic fencing_token manager (active_leases.json via wx .lock, TTL=300s, fail-closed), shell target inspector, and git worktree isolation helper (gracefully degrades to lease_only on non-git dirs).",
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "check",
                "acquire",
                "release",
                "verify",
                "heartbeat",
                "inspect_shell",
                "worktree_create",
                "worktree_list",
                "worktree_inspect",
                "worktree_cleanup",
              ],
              description: "Lease actions (check|acquire|release|verify|heartbeat|inspect_shell) or git worktree isolation actions (worktree_create|worktree_list|worktree_inspect|worktree_cleanup).",
            },
            target: {
              type: "string",
              description: "Directory or file path to lock/check/release/verify (or git repo dir for worktree actions).",
            },
            owner: {
              type: "string",
              description: "Session ID or agent owner identifier.",
            },
            fencing_token: {
              type: "integer",
              description: "Monotonic fencing token for verify/heartbeat/release.",
            },
            ttl_ms: {
              type: "integer",
              description: "Optional lease TTL in ms (default 300000 = 300s).",
            },
            command: {
              type: "string",
              description: "Optional PowerShell/shell command string to inspect for protected path mutations.",
            },
            task_id: {
              type: "string",
              description: "Optional task identifier for worktree_create.",
            },
            worktree_path: {
              type: "string",
              description: "Isolated worktree path for worktree_inspect / worktree_cleanup.",
            },
            branch: {
              type: "string",
              description: "Optional orch-wt/* branch name for worktree_cleanup.",
            },
            delete_branch: {
              type: "boolean",
              description: "If true, deletes the temp orch-wt/* branch during worktree_cleanup.",
            },
            force: {
              type: "boolean",
              description: "If true, forces removal of dirty worktree / unmerged temp branch.",
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: { type: "object", additionalProperties: true },
        execute: async (rawInput, toolCtx) => {
          const input = rawInput && typeof rawInput === "object" ? rawInput : {};
          const action = String(input.action || "check").trim().toLowerCase();
          const defaultOwner = String(input.owner || toolCtx?.sessionID || "orchestrator").trim();
          if (action === "worktree_create") {
            const wt = createWorktree({
              repoDir: input.target || setupDir || process.cwd(),
              taskId: input.task_id || defaultOwner,
            });
            return {
              content: wt.ok
                ? wt.mode === "git_worktree"
                  ? `🌿 Isolated git worktree created: ${wt.worktree_path} (branch=${wt.branch})`
                  : `ℹ️ Non-git folder (${wt.reason}); continue using lease_guard.`
                : `⛔ Worktree create failed: ${wt.error}`,
              output: { ...wt, action },
            };
          }
          if (action === "worktree_list") {
            const wt = listWorktrees({ repoDir: input.target || setupDir || process.cwd() });
            return {
              content: `🌿 Worktrees (${wt.mode}): ${wt.worktrees.length}`,
              output: { ...wt, action },
            };
          }
          if (action === "worktree_inspect") {
            const wt = inspectWorktree({ worktreePath: input.worktree_path || input.target });
            return {
              content: wt.ok
                ? `🔎 Worktree ${wt.worktree_path} (branch=${wt.branch}, dirty=${wt.dirty})`
                : `⛔ Worktree inspect failed: ${wt.error}`,
              output: { ...wt, action },
            };
          }
          if (action === "worktree_cleanup") {
            const wt = cleanupWorktree({
              repoDir: input.target || setupDir || process.cwd(),
              worktreePath: input.worktree_path,
              branch: input.branch,
              force: Boolean(input.force),
              deleteBranch: Boolean(input.delete_branch),
            });
            return {
              content: wt.ok
                ? `🧹 Worktree cleanup OK (removed=${wt.removed}, branch_deleted=${wt.branch_deleted})`
                : `⛔ Worktree cleanup failed: ${wt.error}`,
              output: { ...wt, action },
            };
          }
          if (action === "inspect_shell") {
            const info = inspectShellTarget(input.command || "");
            return {
              content: `🔒 Shell Inspection: touchesProtected=${info.touchesProtected}, mutates=${info.mutates}, targets=[${info.targets.join(", ")}] (${info.reason})`,
              output: { ok: true, action, ...info, runtime_hooks: runtimeHookCapabilities },
            };
          }
          if (action === "acquire") {
            const res = leaseGuard.acquireLease({
              target: input.target || setupDir || process.cwd(),
              owner: defaultOwner,
              ttlMs: input.ttl_ms,
            });
            return {
              content: res.ok
                ? `🔒 Lease acquired on ${res.lease.target} (owner=${res.lease.owner}, fencing_token=${res.fencing_token}, ttl=${res.lease.ttl_ms}ms)`
                : `⛔ Lease acquire denied: ${res.error}`,
              output: { ...res, action, runtime_hooks: runtimeHookCapabilities },
            };
          }
          if (action === "heartbeat") {
            const res = leaseGuard.heartbeatLease({
              target: input.target || setupDir || process.cwd(),
              owner: defaultOwner,
              fencingToken: input.fencing_token,
              ttlMs: input.ttl_ms,
            });
            return {
              content: res.ok
                ? `💓 Lease heartbeat OK on ${res.lease.target} (fencing_token=${res.fencing_token})`
                : `⛔ Lease heartbeat failed: ${res.error}`,
              output: { ...res, action, runtime_hooks: runtimeHookCapabilities },
            };
          }
          if (action === "release") {
            const res = leaseGuard.releaseLease({
              target: input.target || setupDir || process.cwd(),
              owner: input.owner ? defaultOwner : undefined,
              fencingToken: input.fencing_token,
            });
            return {
              content: res.ok
                ? `🔓 Lease release (${res.released ? "released" : res.reason})`
                : `⛔ Lease release denied: ${res.error}`,
              output: { ...res, action, runtime_hooks: runtimeHookCapabilities },
            };
          }
          if (action === "verify") {
            const res = leaseGuard.verifyFencingToken({
              target: input.target || setupDir || process.cwd(),
              fencingToken: input.fencing_token,
              owner: input.owner ? defaultOwner : undefined,
            });
            return {
              content: res.ok
                ? `✅ Fencing token ${res.fencing_token} verified on ${res.lease.target}`
                : `⛔ Fencing token invalid: ${res.error}`,
              output: { ...res, action, runtime_hooks: runtimeHookCapabilities },
            };
          }
          const res = leaseGuard.checkLeases({ target: input.target });
          const shellCheck = input.command ? inspectShellTarget(input.command) : null;
          return {
            content: res.ok
              ? `🔎 Lease Check: ${input.target ? `active=${res.active}` : `active_count=${res.count}`} (last_fencing_token=${res.last_fencing_token})`
              : `⛔ Lease check error (fail-closed): ${res.error}`,
            output: { ...res, action: "check", ...(shellCheck ? { shell_inspection: shellCheck } : {}), runtime_hooks: runtimeHookCapabilities },
          };
        },
      });

      editor.add({
        name: "discover",
        options: { namespace: "orchestrator", codemode: false },
        description:
          "Dynamic capability discovery & verified memory (Discover-Before-Deny). Use action='scan' to inspect live installed plugins, skills, commands, agents, visible models, and local ports; 'remember'/'recall' to persist/query discovered tools across sessions; 'verify' to re-check live ports & plugin availability after OpenCode updates.",
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["scan", "remember", "recall", "verify"],
              description: "scan | remember | recall | verify",
            },
            query: {
              type: "string",
              description: "Optional keyword filter (e.g. 'image', 'vision', 'memory').",
            },
            key: {
              type: "string",
              description: "Unique key when action='remember' (e.g. 'image_tool').",
            },
            capability: {
              type: "string",
              description: "Short description of what this tool/provider can do.",
            },
            how_to_use: {
              type: "string",
              description: "Exact invocation pattern or CLI/tool name.",
            },
            verified: {
              type: "boolean",
              description: "Whether this capability was verified live.",
            },
            append_note: {
              type: "boolean",
              description: "If true, also append to MEMORY_NOTES.md.",
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: { type: "object", additionalProperties: true },
        execute: async (rawInput) => {
          const input = rawInput && typeof rawInput === "object" ? rawInput : {};
          const action = String(input.action || "scan").trim().toLowerCase();
          if (action === "remember") {
            const entry = discoveryStore.remember({
              key: input.key,
              capability: input.capability,
              how_to_use: input.how_to_use,
              verified: Boolean(input.verified),
              appendNote: Boolean(input.append_note),
            });
            return {
              content: `✅ Saved discovered capability: ${entry.key} (${entry.verified ? "verified" : "unverified"})`,
              output: { ok: true, action, entry },
            };
          }
          if (action === "recall") {
            const entries = discoveryStore.recall(input.query || "");
            const lines = entries.length
              ? entries.map((e) => `- ${e.key} [${e.verified ? "verified" : "unverified"}]: ${e.capability} -> ${e.how_to_use}`)
              : ["(no matching entries in discovered_capabilities.json)"];
            return {
              content: `🧠 Discovery Memory (${entries.length}):\n${lines.join("\n")}`,
              output: { ok: true, action, count: entries.length, entries },
            };
          }
          const scanned = scanInstalledCapabilities({ query: input.query || "" });
          const ports = await probeLiveLocalPorts();
          const alivePorts = ports.filter((p) => p.alive);
          const vis = getVisibleModels({ searchQuery: input.query || "" });
          const memEntries = discoveryStore.recall(input.query || "");
          const lines = [
            `🔎 Live Capability Scan (query=${input.query || "*"})`,
            `- Alive Local Ports (${alivePorts.length}/${ports.length}): ${alivePorts.map((p) => `:${p.port}${p.service ? `(${p.service})` : ""}`).join(", ") || "none"}`,
            `- Plugins (${scanned.plugins.length}): ${scanned.plugins.map((p) => `${p.id}${p.buildId ? `@${p.buildId}` : ""}`).join(", ") || "none"}`,
            `- Skills (${scanned.skills.length}): ${scanned.skills.map((s) => s.name).join(", ") || "none"}`,
            `- Commands (${scanned.commands.length}): ${scanned.commands.join(", ") || "none"}`,
            `- Agents (${scanned.agents.length}): ${scanned.agents.map((a) => `${a.id}(${a.mode})`).join(", ") || "none"}`,
            `- Matching Visible Models: ${vis.visible_count}`,
            `- Saved Discovery Memory: ${memEntries.length}`,
          ];
          return {
            content: lines.join("\n"),
            output: {
              ok: true,
              action,
              ports,
              plugins: scanned.plugins,
              skills: scanned.skills,
              commands: scanned.commands,
              agents: scanned.agents,
              visible_models_count: vis.visible_count,
              memory_entries: memEntries,
            },
          };
        },
      });

      editor.add({
        name: "models",
        options: { namespace: "orchestrator", codemode: false },
        description:
          "Return ONLY currently visible OpenCode providers and models respecting the user's Manage models toggles, disabled_providers, newly added providers/models, and deletions. Call this before offering model choices or calling subagent/orchestrator_spawn.",
        input: {
          type: "object",
          properties: {
            provider: {
              type: "string",
              description: "Optional filter by provider ID or display name (e.g., 'team-host', 'my-proxy').",
            },
            search: {
              type: "string",
              description: "Optional keyword filter across model ID or name (e.g., 'deepseek', '6.3').",
            },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            default_model: { type: ["string", "null"] },
            disabled_providers: { type: "array", items: { type: "string" } },
            visible_count: { type: "integer" },
            hidden_count: { type: "integer" },
            wal_snapshot_used: { type: "boolean" },
            favorites: { type: "array", items: { type: "string" } },
            recent: { type: "array", items: { type: "string" } },
            visible_by_provider: { type: "object", additionalProperties: true },
            warning: { type: "string" },
          },
          required: ["ok", "visible_count", "hidden_count", "visible_by_provider"],
          additionalProperties: true,
        },
        execute: async (rawInput, toolCtx) => {
          const input = rawInput && typeof rawInput === "object" ? rawInput : {};
          const res = getVisibleModels({
            providerFilter: input.provider || "",
            searchQuery: input.search || "",
          });
          const caps = loadModelCapabilities();
          const visCaps = {};
          const fpIds = [];
          for (const pinfo of Object.values(res.visible_by_provider || {})) {
            for (const m of pinfo?.models || []) {
              fpIds.push(m.full_id);
              if (caps.models?.[m.full_id]) visCaps[m.full_id] = caps.models[m.full_id];
            }
          }
          const output = { ...res, capabilities: visCaps, core_four_team: caps.core_four_team || [] };
          const sid = toolCtx?.sessionID;
          if (sid) {
            const key = `${sid}|${input.provider || ""}|${input.search || ""}`;
            const rep = checkModelsRepeat(modelsRepeatCache, key, fpIds.sort().join(","), Date.now());
            if (rep.repeat) {
              return { content: formatModelsRepeatNotice(res, rep.ageMs), output: { ...output, repeat_suppressed: true } };
            }
          }
          return { content: formatModelsSummary(res), output };
        },
      });

      editor.add({
        name: "spawn",
        options: { namespace: "orchestrator", codemode: false },
        description:
          "Create and prompt a child subagent session under a user-chosen visible model with anti-refusal file attachments, round/attempt metadata, and live delegation trace banner.",
        input: {
          type: "object",
          properties: {
            agent: {
              type: "string",
              description: "Target subagent name (e.g., 'council-manager', 'council-reviewer', 'council-planner', 'council-researcher', 'council-executor', 'explore').",
            },
            prompt: {
              type: "string",
              description: "Full instruction prompt for the child subagent.",
            },
            providerID: {
              type: "string",
              description: "Optional explicit providerID selected by the user (e.g., 'team-host', 'my-proxy').",
            },
            modelID: {
              type: "string",
              description: "Optional explicit modelID selected by the user (e.g., 'manager-model', 'acme/main-model').",
            },
            variant: {
              type: "string",
              description: "Optional reasoning/variant tag (e.g., 'high', 'max').",
            },
            title: {
              type: "string",
              description: "Optional short title for the child session.",
            },
            role_label: {
              type: "string",
              description: "Optional clear Arabic/English role label shown in the trace banner.",
            },
            round: {
              type: "integer",
              description: "Current task round (1..20, default 1).",
            },
            max_rounds: {
              type: "integer",
              description: "Per-task max rounds budget (1..20, default 5).",
            },
            attempt: {
              type: "integer",
              description: "Retry attempt count on refusal/failure (1..3, default 1).",
            },
            attach_files: {
              type: "array",
              items: { type: "string" },
              description: "Optional local file paths whose contents should be attached inline so the child cannot claim lack of file access.",
            },
          },
          required: ["agent", "prompt"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            sessionID: { type: "string" },
            parentID: { type: ["string", "null"] },
            fallback: { type: "string" },
            error: { type: "string" },
            agent: { type: "string" },
            model: { type: ["string", "null"] },
            visibilityStatus: { type: "string" },
            trace_banner: { type: "string" },
            attached: { type: "array", items: { type: "object", additionalProperties: true } },
            skipped: { type: "array", items: { type: "object", additionalProperties: true } },
            prepared_prompt_preview: { type: "string" },
          },
          required: ["ok", "agent"],
          additionalProperties: true,
        },
        execute: async (rawInput, toolCtx) => {
          const input = rawInput && typeof rawInput === "object" ? rawInput : {};
          const agent = String(input.agent || "").trim();
          const prompt = String(input.prompt || "").trim();
          if (!agent || !prompt) {
            return {
              content: "Error: both 'agent' and 'prompt' are required.",
              output: { ok: false, error: "agent and prompt are required" },
            };
          }

          let sessionDir = setupDir;
          let parentObj = null;
          const parentID = toolCtx?.sessionID || undefined;
          if (parentID && typeof ctx?.session?.get === "function") {
            try {
              const rawParent = await ctx.session.get({ sessionID: parentID });
              parentObj = rawParent?.data ?? rawParent;
              if (typeof parentObj?.directory === "string" && parentObj.directory) {
                sessionDir = parentObj.directory;
              }
            } catch {
              // ignore non-fatal lookup error
            }
          }

          const parentAgent = String(parentObj?.agent || "orchestrator");
          const parentModel = extractModelString(parentObj) || getAgentDefaultModel(parentAgent);
          const rootID = parentObj?.parentID ? (traceStore.get(parentID)?.rootID || parentObj.parentID) : (parentID || "");
          const round = clampPositiveInt(input.round, 1, 1, 20);
          const maxRounds = clampPositiveInt(input.max_rounds, DEFAULT_TASK_ROUNDS, 1, 20);
          const attempt = clampPositiveInt(input.attempt, 1, 1, DEFAULT_MAX_ATTEMPTS);

          const isExecRole = /(?:exec|build|write)/i.test(agent);
          const promptShellInspect = inspectShellTarget(prompt);
          if (isExecRole && sessionDir) {
            const leaseCheck = leaseGuard.checkLeases({ target: sessionDir });
            if (!leaseCheck.ok) {
              return {
                content: `⛔ LeaseGuard fail-closed on ${sessionDir}: ${leaseCheck.error}`,
                output: { ok: false, error: `lease_guard_fail_closed:${leaseCheck.error}`, agent },
              };
            }
            if (leaseCheck.active && parentID && leaseCheck.lease.owner !== parentID) {
              return {
                content: `⛔ Target directory ${leaseCheck.target} is leased by ${leaseCheck.lease.owner} (fencing_token=${leaseCheck.lease.fencing_token}).`,
                output: { ok: false, error: "lease_conflict", active_lease: leaseCheck.lease, agent },
              };
            }
          }
          if (promptShellInspect.mutates) {
            for (const protTarget of promptShellInspect.targets) {
              const pCheck = leaseGuard.checkLeases({ target: protTarget });
              if (!pCheck.ok || (pCheck.active && parentID && pCheck.lease.owner !== parentID)) {
                return {
                  content: `⛔ LeaseGuard blocked protected path mutation (${protTarget}): ${pCheck.error || `leased_by:${pCheck.lease?.owner}`}`,
                  output: { ok: false, error: pCheck.error || "protected_target_leased", target: protTarget, agent },
                };
              }
            }
          }

          const { textBlock, attached, skipped } = loadAttachedSnippets(input.attach_files, sessionDir);
          const antiRefusalHeader = buildHonestAntiRefusalHeader(agent, input.providerID, input.modelID);
          const fullPrompt = `${antiRefusalHeader}${prompt}${textBlock}`;

          const { modelObj, visibilityStatus } = resolveVisibleModelObj(input);

          const modelString = modelObj
            ? `${modelObj.providerID}/${modelObj.id}${modelObj.variant ? `#${modelObj.variant}` : ""}`
            : undefined;

          if (typeof ctx?.session?.create !== "function" || typeof ctx?.session?.prompt !== "function") {
            const previewBanner = formatTraceBanner({
              parentAgent,
              parentModel,
              agent,
              model: modelString || "default",
              roleLabel: input.role_label || "",
              round,
              maxRounds,
              attempt,
              maxAttempts: DEFAULT_MAX_ATTEMPTS,
              status: "fallback_native",
            });
            return {
              content:
                `${previewBanner}\n` +
                `ctx.session.create is not exposed in this runtime. Use native \`subagent\` tool directly with agent="${agent}"` +
                (modelString ? `, model="${modelString}"` : "") +
                ` and pass the attached context (${attached.length} files read).`,
              output: {
                ok: false,
                fallback: "use_native_subagent",
                agent,
                model: modelString || null,
                visibilityStatus,
                trace_banner: previewBanner,
                attached,
                skipped,
                prepared_prompt_preview: fullPrompt.slice(0, 1500),
              },
            };
          }

          try {
            const createPayload = {
              agent,
              ...(parentID ? { parentID } : { location: { directory: sessionDir || process.cwd() } }),
              ...(input.title ? { title: String(input.title).trim().slice(0, 160) } : {}),
              ...(modelObj ? { model: modelObj } : {}),
            };
            const createdRaw = await ctx.session.create(createPayload, toolCtx?.signal ? { signal: toolCtx.signal } : undefined);
            const created = createdRaw?.data ?? createdRaw;
            const childID = created?.id;
            if (!childID) {
              throw new Error("session.create returned no child session ID");
            }
            const resolvedModel = modelString || extractModelString(created) || getAgentDefaultModel(agent) || "agent-default";
            const traceEntry = traceStore.upsert(childID, {
              parentID: parentID || null,
              rootID: rootID || parentID || null,
              parentAgent,
              parentModel,
              agent,
              model: resolvedModel,
              roleLabel: String(input.role_label || "").trim(),
              round,
              maxRounds,
              attempt,
              maxAttempts: DEFAULT_MAX_ATTEMPTS,
              status: "running",
            });
            const banner = formatTraceBanner(traceEntry);
            let promptErr = "";
            const promptPromise = Promise.resolve(
              ctx.session.prompt(
                { sessionID: childID, text: fullPrompt },
                toolCtx?.signal ? { signal: toolCtx.signal } : undefined,
              ),
            ).catch((e) => {
              promptErr = String(e?.message || e);
              traceStore.upsert(childID, { status: "failed", lastError: promptErr });
            });
            await Promise.race([promptPromise, sleepMs(250, toolCtx?.signal)]);
            const settled = await waitForChildSettlement(
              ctx,
              childID,
              traceStore,
              DEFAULT_SPAWN_WAIT_TIMEOUT_MS,
              { signal: toolCtx?.signal },
            );
            const finalStatus = promptErr && settled.status !== "finished" ? "failed" : settled.status;
            const childSummary = settled.child_summary || "";
            const finalErr = promptErr || settled.error || "";
            const updatedEntry = traceStore.upsert(childID, {
              status: finalStatus,
              lastError: finalStatus === "finished" ? "" : finalErr,
            });
            const finalBanner = formatTraceBanner(updatedEntry);
            const isOk = finalStatus === "finished";
            const summarySection = childSummary
              ? `\n\n[CHILD RESULT (${agent} / ${resolvedModel} — ${finalStatus})]:\n${childSummary}`
              : `\n\n[CHILD RESULT]: (status=${finalStatus}${finalErr ? `, reason=${finalErr}` : ""}; no extracted text summary)`;
            const statusVerb =
              finalStatus === "finished"
                ? "Completed"
                : finalStatus === "timed_out"
                  ? "Timed out waiting for"
                  : "Failed";
            return {
              content:
                `${finalBanner}\n` +
                `${statusVerb} child session ${childID} (status=${finalStatus}, agent=${agent}, model=${resolvedModel}, visibility=${visibilityStatus}, attached=${attached.length}).` +
                summarySection,
              output: {
                ok: isOk,
                status: finalStatus,
                ...(finalErr ? { error: finalErr } : {}),
                sessionID: childID,
                parentID: parentID || null,
                agent,
                model: resolvedModel,
                visibilityStatus,
                trace_banner: finalBanner,
                attached,
                skipped,
                child_summary: childSummary,
              },
            };
          } catch (err) {
            const errMsg = String(err?.message || err);
            const failBanner = formatTraceBanner({
              parentAgent,
              parentModel,
              agent,
              model: modelString || "default",
              roleLabel: input.role_label || "",
              round,
              maxRounds,
              attempt,
              maxAttempts: DEFAULT_MAX_ATTEMPTS,
              status: "failed",
              lastError: errMsg,
            });
            return {
              content:
                `${failBanner}\n` +
                `orchestrator_spawn fallback (${errMsg}). Use native \`subagent\` tool with agent="${agent}"` +
                (modelString ? `, model="${modelString}"` : "") +
                ` and \`subagent_context\` if additional context injection is needed.`,
              output: {
                ok: false,
                fallback: "use_native_subagent",
                error: errMsg,
                agent,
                model: modelString || null,
                visibilityStatus,
                trace_banner: failBanner,
                attached,
                skipped,
              },
            };
          }
        },
      });

      editor.add({
        name: "spawn_batch",
        options: { namespace: "orchestrator", codemode: false },
        description:
          "Dispatch multiple child subagent tasks with bounded concurrency (default max_concurrency=2, clamped 1..8), per-child timeout watchdog, and wait/detach modes. Returns only short child summaries: for anything longer give each task its own output_file (the agent needs a file-writing tool) and read that file afterwards. Tasks run on my-proxy/acme/main-model unless you pass both providerID and modelID.",
        input: {
          type: "object",
          properties: {
            tasks: {
              type: "array",
              minItems: 1,
              maxItems: 10,
              items: {
                type: "object",
                properties: {
                  agent: { type: "string" },
                  prompt: { type: "string" },
                  providerID: { type: "string" },
                  modelID: { type: "string" },
                  variant: { type: "string" },
                  title: { type: "string" },
                  role_label: { type: "string" },
                  attach_files: { type: "array", items: { type: "string" } },
                  output_file: {
                    type: "string",
                    description: "File this worker alone writes its full report to (absolute, or relative to the session directory). Two tasks in one batch cannot share it.",
                  },
                },
                required: ["agent", "prompt"],
                additionalProperties: false,
              },
            },
            mode: {
              type: "string",
              enum: ["wait", "detach"],
              description: "'wait' awaits completion with per-child timeout and returns summaries; 'detach' launches and returns sessionIDs immediately.",
            },
            max_concurrency: {
              type: "integer",
              description: "Bounded parallel workers (1..8, default 2 for safe proxy/provider load).",
            },
            timeout_ms: {
              type: "integer",
              description: "Per-child timeout in ms (15000..300000, default 180000).",
            },
          },
          required: ["tasks"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            mode: { type: "string" },
            max_concurrency: { type: "integer" },
            completed: { type: "integer" },
            failed: { type: "integer" },
            results: { type: "array", items: { type: "object", additionalProperties: true } },
          },
          required: ["ok", "mode", "results"],
          additionalProperties: true,
        },
        execute: async (rawInput, toolCtx) => {
          const input = rawInput && typeof rawInput === "object" ? rawInput : {};
          const tasks = Array.isArray(input.tasks) ? input.tasks.slice(0, 10) : [];
          if (tasks.length === 0) {
            return { content: "Error: tasks array must be non-empty.", output: { ok: false, mode: "wait", results: [] } };
          }
          if (typeof ctx?.session?.create !== "function" || typeof ctx?.session?.prompt !== "function") {
            return {
              content: "ctx.session.create/prompt not exposed in this runtime.",
              output: { ok: false, mode: "wait", error: "session_api_unavailable", results: [] },
            };
          }
          const mode = input.mode === "detach" ? "detach" : "wait";
          const maxConc = clampPositiveInt(input.max_concurrency, 2, 1, BATCH_MAX_CONCURRENCY);
          const timeoutMs = clampPositiveInt(input.timeout_ms, 180000, 15000, 300000);
          let sessionDir = setupDir;
          let parentObj = null;
          const parentID = toolCtx?.sessionID || undefined;
          if (parentID && typeof ctx?.session?.get === "function") {
            try {
              const rawP = await ctx.session.get({ sessionID: parentID });
              parentObj = rawP?.data ?? rawP;
              if (typeof parentObj?.directory === "string" && parentObj.directory) sessionDir = parentObj.directory;
            } catch { /* non-fatal */ }
          }
          const parentAgent = String(parentObj?.agent || "orchestrator");
          const parentModel = extractModelString(parentObj) || getAgentDefaultModel(parentAgent);
          const rootID = parentObj?.parentID ? (traceStore.get(parentID)?.rootID || parentObj.parentID) : (parentID || "");

          const { prepared, errors: batchErrors } = prepareBatchTasks(tasks, sessionDir);
          if (batchErrors.length > 0) {
            const error = clipText(batchErrors.join("; "), 1500);
            return {
              content: `⛔ Batch rejected before starting any worker: ${error}`,
              output: { ok: false, mode, error, results: [] },
            };
          }

          async function interruptLateChild(childID) {
            if (typeof ctx.session.interrupt !== "function") return { interrupted: false, interrupt_error: "interrupt_unavailable" };
            try {
              const raw = await withDeadlineTimeout(
                Promise.resolve().then(() => ctx.session.interrupt({ sessionID: childID })),
                BATCH_INTERRUPT_TIMEOUT_MS,
                { interrupted: false, late: true },
              );
              const res = raw?.data ?? raw;
              return { interrupted: res?.interrupted !== false, ...(res?.late ? { interrupt_error: "interrupt_timeout" } : {}) };
            } catch (err) {
              return { interrupted: false, interrupt_error: String(err?.message || err) };
            }
          }

          async function runOne(item, idx) {
            const agent = String(item?.agent || "").trim();
            const prompt = String(item?.prompt || "").trim();
            const { outputFile, modelObj, visibilityStatus } = prepared[idx];
            const modelString = `${modelObj.providerID}/${modelObj.id}${modelObj.variant ? `#${modelObj.variant}` : ""}`;
            if (!agent || !prompt) return { index: idx, ok: false, status: "failed", agent, model: modelString, error: "agent and prompt required" };
            const fileBefore = outputFile ? statFile(outputFile) : null;
            const { textBlock, attached } = loadAttachedSnippets(item.attach_files, sessionDir);
            const fullPrompt = `${buildHonestAntiRefusalHeader(agent, modelObj.providerID, modelObj.id)}${prompt}${textBlock}${outputFileContract(outputFile)}`;
            try {
              const createdRaw = await ctx.session.create({
                agent,
                ...(parentID ? { parentID } : { location: { directory: sessionDir || process.cwd() } }),
                ...(item.title ? { title: String(item.title).trim().slice(0, 160) } : {}),
                model: modelObj,
              });
              const created = createdRaw?.data ?? createdRaw;
              const childID = created?.id;
              if (!childID) throw new Error("no child session ID");
              const resolvedModel = modelString;
              traceStore.upsert(childID, {
                parentID: parentID || null,
                rootID: rootID || parentID || null,
                parentAgent,
                parentModel,
                agent,
                model: resolvedModel,
                roleLabel: String(item.role_label || `batch#${idx + 1}`).trim(),
                round: 1,
                maxRounds: DEFAULT_TASK_ROUNDS,
                attempt: 1,
                maxAttempts: DEFAULT_MAX_ATTEMPTS,
                status: "running",
              });
              if (mode === "detach") {
                void ctx.session.prompt({ sessionID: childID, text: fullPrompt }).then(
                  () => traceStore.upsert(childID, { status: "finished" }),
                  (err) => traceStore.upsert(childID, { status: "failed", lastError: String(err?.message || err) }),
                );
                return { index: idx, ok: true, status: "running", sessionID: childID, agent, model: resolvedModel, visibilityStatus, attached: attached.length, ...(outputFile ? { output_file: outputFile } : {}) };
              }
              if (/(?:exec|build|write)/i.test(agent) && sessionDir) {
                const lCheck = leaseGuard.checkLeases({ target: sessionDir });
                if (!lCheck.ok || (lCheck.active && parentID && lCheck.lease.owner !== parentID)) {
                  const lErr = lCheck.error || `leased_by:${lCheck.lease?.owner}`;
                  traceStore.upsert(childID, { status: "failed", lastError: lErr });
                  return { index: idx, ok: false, status: "failed", sessionID: childID, agent, model: resolvedModel, error: lErr, ...describeOutputFile(outputFile, fileBefore) };
                }
              }
              const ac = new AbortController();
              const timer = setTimeout(() => ac.abort(), timeoutMs);
              let promptErr = "";
              try {
                const pReq = Promise.resolve(
                  ctx.session.prompt({ sessionID: childID, text: fullPrompt }, { signal: ac.signal }),
                ).catch((e) => {
                  promptErr = String(e?.message || e);
                });
                await Promise.race([pReq, sleepMs(250, ac.signal)]);
                const settled = await waitForChildSettlement(ctx, childID, traceStore, timeoutMs, {
                  maxSummaryChars: BATCH_CHILD_SUMMARY_CHARS,
                  signal: toolCtx?.signal,
                });
                const finalStatus = promptErr && settled.status !== "finished" ? (ac.signal.aborted ? "timed_out" : "failed") : settled.status;
                const finalErr = finalStatus === "finished" ? "" : (settled.error || promptErr);
                // A late worker keeps using the provider and may still write its file, so stop it before reading the file.
                const stopInfo = finalStatus === "timed_out" ? await interruptLateChild(childID) : {};
                traceStore.upsert(childID, {
                  status: finalStatus,
                  lastError: stopInfo.interrupt_error ? `${finalErr}; interrupt_error=${stopInfo.interrupt_error}` : finalErr,
                });
                return {
                  index: idx,
                  ok: finalStatus === "finished",
                  status: finalStatus,
                  sessionID: childID,
                  agent,
                  model: resolvedModel,
                  visibilityStatus,
                  child_summary: settled.child_summary || "",
                  ...(finalErr ? { error: finalErr } : {}),
                  ...stopInfo,
                  ...describeOutputFile(outputFile, fileBefore),
                };
              } finally {
                clearTimeout(timer);
              }
            } catch (err) {
              const errMsg = String(err?.message || err);
              return { index: idx, ok: false, status: "failed", agent, model: modelString, error: errMsg, ...describeOutputFile(outputFile, fileBefore) };
            }
          }

          const results = new Array(tasks.length);
          let cursor = 0;
          async function worker() {
            while (cursor < tasks.length) {
              const i = cursor++;
              results[i] = await runOne(tasks[i], i);
            }
          }
          await Promise.all(Array.from({ length: Math.min(maxConc, tasks.length) }, () => worker()));
          const completed = results.filter((r) => r?.status === "finished" || (mode === "detach" && r?.ok)).length;
          const timedOut = results.filter((r) => r?.status === "timed_out").length;
          const failed = results.filter((r) => !r?.ok && r?.status !== "timed_out").length;
          return fitBatchResult(
            `🔴 Batch (${mode}, concurrency=${maxConc}): ${completed}/${results.length} completed, ${timedOut} timed_out, ${failed} failed`,
            { ok: failed === 0 && timedOut === 0, mode, max_concurrency: maxConc, completed, timed_out: timedOut, failed, results },
          );
        },
      });

      editor.add({
        name: "trace",
        options: { namespace: "orchestrator", codemode: false },
        description:
          "Show the live President -> Manager -> Worker delegation trace tree with exact agents, models, round progress (k/5), retries, and failure reasons.",
        input: {
          type: "object",
          properties: {
            only_active: {
              type: "boolean",
              description: "If true, return only currently running/busy subagent entries.",
            },
            limit: {
              type: "integer",
              description: "Max recent entries to show (default 25).",
            },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            rootID: { type: ["string", "null"] },
            count: { type: "integer" },
            active_count: { type: "integer" },
            failed_count: { type: "integer" },
            rows: { type: "array", items: { type: "object", additionalProperties: true } },
            formatted: { type: "string" },
          },
          required: ["ok", "count", "formatted"],
          additionalProperties: true,
        },
        execute: async (rawInput, toolCtx) => {
          const input = rawInput && typeof rawInput === "object" ? rawInput : {};
          const callerID = toolCtx?.sessionID || "";
          if (typeof ctx?.session?.list === "function") {
            try {
              const rawList = await ctx.session.list({ root: callerID || undefined });
              const rowsList = unwrapSessionList(rawList);
              const byId = new Map(rowsList.filter((s) => s?.id).map((s) => [s.id, s]));
              for (const s of rowsList) {
                if (!s?.id || !s?.parentID) continue;
                const prev = traceStore.get(s.id);
                const liveStatus = s.status || s.outcome || prev?.status || "unknown";
                const agentName = s.agent || prev?.agent || "subagent";
                const computedRoot = resolveRootId(s.id, byId, prev?.rootID || s.parentID);
                const cleanParentModel = prev?.parentModel && !/^ses_/i.test(prev.parentModel) ? prev.parentModel : getAgentDefaultModel(prev?.parentAgent);
                traceStore.upsert(s.id, {
                  parentID: s.parentID,
                  rootID: computedRoot,
                  agent: agentName,
                  model: extractModelString(s) || (prev?.model && !/^ses_/i.test(prev.model) ? prev.model : "") || getAgentDefaultModel(agentName),
                  parentModel: cleanParentModel || "",
                  status: liveStatus,
                });
              }
            } catch {
              // ignore session.list unavailability
            }
          }
          const rows = traceStore.list({
            rootID: callerID,
            onlyActive: Boolean(input.only_active),
            limit: clampPositiveInt(input.limit, 25, 1, 100),
          });
          const formatted = traceStore.formatTree({
            rootID: callerID,
            onlyActive: Boolean(input.only_active),
            limit: clampPositiveInt(input.limit, 25, 1, 100),
          });
          const activeCount = rows.filter((r) => ["running", "busy", "retry", "spawned"].includes(String(r.status || "").toLowerCase())).length;
          const failedCount = rows.filter((r) => ["failed", "error", "blocked"].includes(String(r.status || "").toLowerCase())).length;
          return {
            content: formatted,
            output: {
              ok: true,
              rootID: callerID || null,
              count: rows.length,
              active_count: activeCount,
              failed_count: failedCount,
              rows,
              formatted,
            },
          };
        },
      });

      editor.add({
        name: "preset",
        options: { namespace: "orchestrator", codemode: false },
        description:
          "Read, save, suggest, or clear flexible team presets (any visible models, manager on/off, worker roles/counts, rounds_per_task) so the Orchestrator remembers the last setup between tasks.",
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["get", "save", "suggest", "clear"],
              description: "Action: 'get' last preset + suggestion, 'save' chosen setup, 'suggest' preset by task_size, or 'clear'.",
            },
            task_size: {
              type: "string",
              enum: ["chat", "consult", "small", "medium", "large"],
              description: "Optional task size hint for smart suggestions.",
            },
            project_dir: {
              type: "string",
              description: "Optional project directory override (defaults to current session directory).",
            },
            mode: {
              type: "string",
              enum: ["chat_only", "parallel_consult", "single_role", "top_only", "plan_review_only", "full_autonomous", "custom"],
              description: "Mode to save.",
            },
            president_model: {
              type: "string",
              description: "Any visible model full_id for Orchestrator.",
            },
            manager_enabled: {
              type: "boolean",
              description: "Whether council-manager is enabled.",
            },
            manager_model: {
              type: "string",
              description: "Any visible model full_id for council-manager.",
            },
            workers: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  agent: { type: "string" },
                  model: { type: "string" },
                  count: { type: "integer" },
                  role_label: { type: "string" },
                },
                required: ["agent"],
                additionalProperties: false,
              },
              description: "Flexible worker list with any visible models and counts.",
            },
            rounds_per_task: {
              type: "integer",
              description: "Per-task round limit (1..20, default 5).",
            },
            notes: {
              type: "string",
              description: "Optional brief note about why this preset worked.",
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            action: { type: "string" },
            source: { type: "string" },
            preset: { type: ["object", "null"], additionalProperties: true },
            suggestion: { type: ["object", "null"], additionalProperties: true },
            formatted: { type: "string" },
          },
          required: ["ok", "action", "formatted"],
          additionalProperties: true,
        },
        execute: async (rawInput, toolCtx) => {
          const input = rawInput && typeof rawInput === "object" ? rawInput : {};
          const action = String(input.action || "get").trim();
          let projectDir = String(input.project_dir || "").trim() || setupDir;
          if (!input.project_dir && toolCtx?.sessionID && typeof ctx?.session?.get === "function") {
            try {
              const rawS = await ctx.session.get({ sessionID: toolCtx.sessionID });
              const sObj = rawS?.data ?? rawS;
              if (typeof sObj?.directory === "string" && sObj.directory) projectDir = sObj.directory;
            } catch {
              // ignore lookup failure
            }
          }

          if (action === "save") {
            const res = memoryStore.save({
              projectDir,
              preset: {
                mode: input.mode,
                president_model: input.president_model,
                manager_enabled: input.manager_enabled,
                manager_model: input.manager_model,
                workers: input.workers,
                rounds_per_task: input.rounds_per_task,
                notes: input.notes,
              },
            });
            const formatted = formatPresetSummary(res.preset, "تم حفظ التشكيلة");
            return {
              content: formatted,
              output: { ok: true, action, source: res.source, preset: res.preset, suggestion: null, formatted },
            };
          }

          if (action === "clear") {
            const res = memoryStore.clear({ projectDir });
            const formatted = `🧹 تم مسح ذاكرة التشكيلة (${res.cleared}).`;
            return {
              content: formatted,
              output: { ok: true, action, source: res.cleared, preset: null, suggestion: null, formatted },
            };
          }

          const visible = getVisibleModels();
          const suggestion = suggestTeamPreset({
            taskSize: input.task_size || "medium",
            visibleRes: visible,
          });
          if (action === "suggest") {
            const formatted = `${formatPresetSummary(suggestion, "اقتراح ذكي")}\n- السبب: ${suggestion.reason}`;
            return {
              content: formatted,
              output: { ok: true, action, source: "suggestion", preset: null, suggestion, formatted },
            };
          }

          const loaded = memoryStore.get({ projectDir });
          const parts = [];
          if (loaded.preset) {
            parts.push(formatPresetSummary(loaded.preset, loaded.source === "project" ? "آخر تشكيلة للمشروع" : "آخر تشكيلة عامة"));
          } else {
            parts.push("🧩 مفيش تشكيلة محفوظة لسه.");
          }
          parts.push(`${formatPresetSummary(suggestion, "اقتراح بديل جاهز")}\n- السبب: ${suggestion.reason}`);
          const formatted = parts.join("\n\n");
          return {
            content: formatted,
            output: { ok: true, action: "get", source: loaded.source, preset: loaded.preset, suggestion, formatted },
          };
        },
      });
    });

    return async () => {
      disposed = true;
      abortController.abort();
      shared.subscribers.delete(instanceToken);
      if (shared.eventOwner === instanceToken) {
        shared.eventOwner = null;
        promoteNextSubscriber();
      }
      if (toolsRegistration && typeof toolsRegistration.dispose === "function") {
        await toolsRegistration.dispose().catch(() => undefined);
      }
    };
  },
};
