// OpenCode Server Plugin: empty-reply-guard. Works only for the one provider you name: "options": { "provider": "my-provider" }.
// When a reply comes back empty or blocked it stops and shows one card: go back and edit your message, or end the chat.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PLUGIN_CONFIG,
  mergePluginConfig,
  runRecoveryWorkflow,
  unwrapData,
} from "./recovery_core.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_LOG_BYTES = 1024 * 1024;

function findOpenCodeCli() {
  const candidates = [];
  if (process.env.OPENCODE_CLI_PATH) candidates.push(process.env.OPENCODE_CLI_PATH);
  const roaming = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const cliRoot = path.join(roaming, "rune-opencode.stable", "cli");
  try {
    const dirs = fs.readdirSync(cliRoot)
      .map((name) => path.join(cliRoot, name, "opencode-cli.exe"))
      .filter((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } })
      .sort()
      .reverse();
    candidates.push(...dirs);
  } catch { /* ignore */ }
  const localShim = path.join(os.homedir(), ".local", "bin", "opencode.cmd");
  if (fs.existsSync(localShim)) candidates.push(localShim);
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function createCliRevertAdapter(cliPath, log = () => {}) {
  if (!cliPath) return null;
  async function runApi(method, apiPath, bodyObj = null) {
    const args = ["api", method, apiPath];
    if (bodyObj !== null) {
      args.push("--data", JSON.stringify(bodyObj));
    }
    const { stdout } = await execFileAsync(cliPath, args, {
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (!stdout || !stdout.trim()) return { data: null };
    try {
      return JSON.parse(stdout);
    } catch {
      return { data: stdout.trim() };
    }
  }
  return {
    async stage({ sessionID, messageID, files = false }) {
      if (!sessionID || !messageID) throw new Error("Missing sessionID or messageID for revert.stage");
      log("cli_revert_stage", { sessionID, messageID, files });
      return runApi("POST", `/api/session/${encodeURIComponent(sessionID)}/revert/stage`, { messageID, files });
    },
    async commit({ sessionID }) {
      if (!sessionID) throw new Error("Missing sessionID for revert.commit");
      log("cli_revert_commit", { sessionID });
      return runApi("POST", `/api/session/${encodeURIComponent(sessionID)}/revert/commit`);
    },
  };
}

function withRevertAdapter(ctx, cliPath, log) {
  if (process.env.EMPTY_REPLY_GUARD_NO_CLI === "1") return ctx;
  const hasNativeRevert = typeof ctx?.session?.revert?.stage === "function";
  if (hasNativeRevert) return ctx;
  const hasForm = typeof ctx?.session?.form?.create === "function" && typeof ctx?.session?.form?.get === "function";
  if (!hasForm) return ctx;
  const adapter = createCliRevertAdapter(cliPath, log);
  if (!adapter) return ctx;
  return {
    ...ctx,
    session: {
      ...ctx.session,
      revert: {
        stage: adapter.stage,
        commit: adapter.commit,
      },
    },
  };
}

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
  const defaultPath = path.join(os.homedir(), ".config", "opencode", cfg.log_file_name || "empty_reply_guard.log");
  const file = process.env.EMPTY_REPLY_GUARD_LOG || defaultPath;
  return function logEvent(event, data = {}) {
    try {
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
  };
}

// Shared cross-realm coordination across multiple OpenCode Desktop setup(ctx) calls in the same PID.
// Uses globalThis + atomic lock file so even N separate ESM module instances across 50 workspaces
// emit at most ONE Fallback notice per (sessionID, failedKey).
const SHARED_KEY = "__emptyReplyGuardShared_v1";
const sharedState = (globalThis[SHARED_KEY] ??= {
  handledIds: new Set(),
  activeSessions: new Set(),
  uiHandledAt: new Map(),
  emittedFbKeys: new Set(),
  eventOwner: null,
});

function normalizeDirectory(dir) {
  if (!dir) return "";
  return String(dir).trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

const FB_LOCK_DIR = process.env.EMPTY_REPLY_GUARD_LOCK_DIR || path.join(os.tmpdir(), "empty_reply_guard_locks");
const FB_LOCK_TTL_MS = 10 * 60 * 1000;

function acquireFallbackLock(sessionID, failedKey) {
  const fullKey = `${String(sessionID || "")}::${String(failedKey || "")}`;
  if (sharedState.emittedFbKeys.has(fullKey)) return false;
  sharedState.emittedFbKeys.add(fullKey);
  while (sharedState.emittedFbKeys.size > 500) {
    const oldest = sharedState.emittedFbKeys.values().next().value;
    sharedState.emittedFbKeys.delete(oldest);
  }
  const lockDir = process.env.EMPTY_REPLY_GUARD_LOCK_DIR || FB_LOCK_DIR;
  try {
    fs.mkdirSync(lockDir, { recursive: true });
    // Safe TTL cleanup of stale lock files
    try {
      const now = Date.now();
      for (const name of fs.readdirSync(lockDir)) {
        const fp = path.join(lockDir, name);
        try {
          if (now - fs.statSync(fp).mtimeMs > FB_LOCK_TTL_MS) fs.unlinkSync(fp);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    const safeName = fullKey.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120) + ".lock";
    const lockPath = path.join(lockDir, safeName);
    const fd = fs.openSync(lockPath, "wx");
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    return true;
  }
}

export default {
  id: DEFAULT_PLUGIN_CONFIG.plugin_id,
  async setup(ctx) {
    let disposed = false;
    const cfg = loadLocalConfig();
    cfg.target_provider = String(ctx.options?.provider || cfg.target_provider || "").trim();
    const log = makeLogger(cfg);
    if (!cfg.target_provider) return log("no_provider_set", { hint: "options.provider" });
    const handledIds = sharedState.handledIds;
    const activeSessions = sharedState.activeSessions;
    const uiHandledAt = sharedState.uiHandledAt;
    const abortController = new AbortController();
    const setupToken = Symbol("empty-reply-guard-instance");
    const setupDir = normalizeDirectory(ctx?.directory || ctx?.location?.directory || ctx?.project?.directory || "");

    async function processSessionEvent(sessionID, eventError = null, source = "idle") {
      if (disposed || !sessionID || activeSessions.has(sessionID)) return;
      activeSessions.add(sessionID);
      try {
        // OpenCode 2.6.4 exposes POST /api/session/{id}/revert/{stage,commit} via its
        // official CLI API even when ctx.session.revert is omitted on server plugins.
        const effCtx = withRevertAdapter(ctx, findOpenCodeCli(), log);
        // When plugin still lacks form/revert, allow Desktop UI grace window
        // to spawn the native Question card via SDK before emitting a headless/CLI fallback notice.
        const graceMs = Math.max(100, Number(cfg.desktop_ui_grace_ms ?? DEFAULT_PLUGIN_CONFIG.desktop_ui_grace_ms ?? 1200));
        const dedupeMs = Math.max(1000, Number(cfg.ui_dedupe_window_ms ?? DEFAULT_PLUGIN_CONFIG.ui_dedupe_window_ms ?? 15000));
        const hasNativeForm = typeof effCtx?.session?.form?.create === "function"
          && typeof effCtx?.session?.revert?.stage === "function";
        if (!hasNativeForm) {
          await new Promise((r) => setTimeout(r, graceMs));
          if (disposed) return;
          const uiTs = uiHandledAt.get(sessionID) || 0;
          if (Date.now() - uiTs < dedupeMs) {
            log("desktop_ui_handling", { sessionID, source });
            return;
          }
        }

        const session = unwrapData(await effCtx.session.get({ sessionID }));
        const sessionDir = normalizeDirectory(session?.location?.directory || session?.directory || "");
        if (source === "experimental.idle" && setupDir && sessionDir && sessionDir !== setupDir) {
          return;
        }
        const rawCtx = await effCtx.session.context({ sessionID });
        const messages = Array.isArray(rawCtx) ? rawCtx : (Array.isArray(rawCtx?.data) ? rawCtx.data : []);
        const outcome = await runRecoveryWorkflow({
          ctx: effCtx,
          sessionID,
          messages,
          session,
          eventError,
          handledIds,
          config: cfg,
          log,
          isDisposed: () => disposed,
          acquireFallbackLock,
        });
        if (outcome?.action && outcome.action !== "skip") {
          log("recovery_workflow_done", { sessionID, source, action: outcome.action });
        }
      } catch (err) {
        log("recovery_hook_error", { sessionID, source, error: String(err?.message || err) });
      } finally {
        activeSessions.delete(sessionID);
      }
    }

    // Primary trigger: SINGLE global eventOwner across all open workspaces (same idea as task-loop).
    // Prevents 50 duplicate event.subscribe() streams inside OpenCode Desktop PID.
    if (typeof ctx?.event?.subscribe === "function" && !sharedState.eventOwner) {
      sharedState.eventOwner = setupToken;
      (async () => {
        let matchingEventCount = 0;
        try {
          const eventTypes = Array.isArray(cfg.event_types) && cfg.event_types.length
            ? cfg.event_types
            : DEFAULT_PLUGIN_CONFIG.event_types;
          const stream = ctx.event.subscribe({
            types: eventTypes,
            signal: abortController.signal,
          });
          for await (const ev of stream) {
            if (disposed || sharedState.eventOwner !== setupToken) break;
            matchingEventCount += 1;
            if (ev?.type === "form.created") {
              const frm = ev?.data?.form || ev?.data;
              const sid = frm?.sessionID;
              if (sid && String(frm?.id || "").startsWith("frm_empty_")) {
                uiHandledAt.set(sid, Date.now());
              }
              continue;
            }
            if (ev?.type === "session.revert.staged") {
              const sid = ev?.data?.sessionID;
              if (sid) uiHandledAt.set(sid, Date.now());
              continue;
            }
            const sessionID = ev?.data?.sessionID || ev?.sessionID;
            const evErr = ev?.type === "session.execution.failed" ? (ev?.data?.error || ev?.error || null) : null;
            // Run in non-blocking task so event stream never blocks waiting for UI form.created
            Promise.resolve().then(() => processSessionEvent(sessionID, evErr, ev?.type || "event"));
          }
          if (!disposed && !abortController.signal.aborted && matchingEventCount === 0) {
            log("event_stream_ended_empty", { eventTypes });
          }
        } catch (err) {
          if (!disposed && !abortController.signal.aborted) {
            log("event_stream_error", { error: String(err?.message || err) });
          }
        } finally {
          if (sharedState.eventOwner === setupToken) {
            sharedState.eventOwner = null;
          }
        }
      })();
    }

    // Secondary belt-and-suspenders hook on normal BetweenTurns idle (directory-scoped)
    await ctx.session.hook("experimental.idle", async (ev) => {
      if (disposed) return;
      if (Array.isArray(ev?.background) && ev.background.length > 0) return;
      await processSessionEvent(ev?.sessionID, null, "experimental.idle");
    });

    log("plugin_setup", {
      targetProvider: cfg.target_provider,
      appVersion: ctx?.app?.version ?? null,
      hasEventSubscribe: typeof ctx?.event?.subscribe === "function",
      isEventOwner: sharedState.eventOwner === setupToken,
    });
    return () => {
      disposed = true;
      abortController.abort();
      if (sharedState.eventOwner === setupToken) {
        sharedState.eventOwner = null;
      }
    };
  },
};
