// OpenCode Server Plugin: universal-context-guard
// Provider-agnostic (NO providerID filter): works on ALL existing, new, and future providers.
// 1) Non-destructive request-time pruning of older duplicate/edited file reads above 35%/50% budget.
// 2) Disk-backed compaction pin preventing post-compaction amnesia and upload requests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PLUGIN_BUILD_ID,
  PLUGIN_ID,
  buildCompactionPinBlock,
  injectSystemPin,
  parseTasksSummaryFromDisk,
  pruneContextMessages,
  readOpenCodeConfigCached,
  resolveInputLimitTokens,
} from "./guard_core.mjs";
import {
  buildHandoffMarkdown,
  buildHandoffPinText,
  shouldTriggerHandoff,
  writeHandoffFileIfProject,
} from "./handoff_helper.mjs";

const MAX_LOG_BYTES = 1024 * 1024;

function makeLogger() {
  const file = process.env.UNIVERSAL_CONTEXT_GUARD_LOG
    || path.join(os.homedir(), ".config", "opencode", "context_guard.log");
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
        JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, buildId: PLUGIN_BUILD_ID, event, ...data }) + "\n",
        "utf8",
      );
    } catch { /* non-fatal */ }
  };
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    let disposed = false;
    const log = makeLogger();
    const shared = (globalThis.__universalContextGuardShared = globalThis.__universalContextGuardShared || {
      opencodeCfgCache: { mtimeMs: 0, cfg: null },
      compactedSessions: new Set(),
      loggedSessions: new Set(),
      handoffState: new Map(),
      childCache: new Map(),
    });
    if (!shared.handoffState) shared.handoffState = new Map();
    if (!shared.childCache) shared.childCache = new Map();
    const pendingTimers = new Set();

    const fallbackDir = ctx?.location?.directory || ctx?.location?.project?.directory || "";

    async function resolveSessionMeta(ev) {
      let directory = typeof ev?.directory === "string" && ev.directory ? ev.directory : "";
      let isChild = Boolean(ev?.parentID);
      const sid = ev?.sessionID;
      if (sid && !ev?.parentID && shared.childCache.has(sid)) {
        isChild = shared.childCache.get(sid);
      }
      if (sid && (!directory || (!ev?.parentID && !shared.childCache.has(sid))) && typeof ctx?.session?.get === "function") {
        try {
          const raw = await ctx.session.get({ sessionID: sid });
          const session = raw && typeof raw === "object" && "data" in raw && raw.data !== undefined ? raw.data : raw;
          if (!directory && typeof session?.directory === "string" && session.directory) directory = session.directory;
          isChild = Boolean(session?.parentID);
          if (shared.childCache.size > 500) shared.childCache.clear();
          shared.childCache.set(sid, isChild);
        } catch { /* fall back to ctx.location */ }
      }
      return { directory: directory || fallbackDir, isChild };
    }

    if (typeof ctx?.session?.hook === "function") {
      // Provider-agnostic "context" hook (no providerID filter)
      await ctx.session.hook("context", async (ev) => {
        if (disposed || !ev) return;
        try {
          const cfg = readOpenCodeConfigCached(shared.opencodeCfgCache);
          const limitTokens = resolveInputLimitTokens(ev, cfg);
          const stats = pruneContextMessages(ev, { limitTokens });

          const { directory: workspaceDir, isChild } = await resolveSessionMeta(ev);
          const tasksSummary = parseTasksSummaryFromDisk(workspaceDir);
          const sid = ev?.sessionID || "";
          if (tasksSummary.exists || (sid && shared.compactedSessions.has(sid))) {
            const pinText = buildCompactionPinBlock(workspaceDir, tasksSummary);
            injectSystemPin(ev, pinText);
          }

          if (sid && stats.overProtectedBudget) {
            const decision = shouldTriggerHandoff({
              sessionID: sid,
              stats,
              isChild,
              stateMap: shared.handoffState,
            });
            if (decision.trigger) {
              const md = buildHandoffMarkdown({
                sessionID: sid,
                providerID: ev?.model?.providerID ?? null,
                modelID: ev?.model?.id ?? null,
                stats,
                tasksSummary,
                workspaceDir,
              });
              const handoffPath = writeHandoffFileIfProject(workspaceDir, md);
              injectSystemPin(ev, buildHandoffPinText({ handoffPath, stats, tasksSummary }));
              const nextState = {
                lastAt: Date.now(),
                compacts: decision.allowCompact ? decision.prev.compacts + 1 : decision.prev.compacts,
                handoffs: decision.prev.handoffs + 1,
              };
              if (shared.handoffState.size > 500) shared.handoffState.clear();
              shared.handoffState.set(sid, nextState);

              const willCompact = decision.allowCompact && typeof ctx?.session?.compact === "function";
              if (willCompact) {
                const timer = setTimeout(() => {
                  pendingTimers.delete(timer);
                  if (disposed) return;
                  Promise.resolve(ctx.session.compact({ sessionID: sid })).catch((err) => {
                    log("auto_compact_error", { sessionID: sid, error: String(err?.message || err) });
                  });
                }, 150);
                pendingTimers.add(timer);
              }
              log("over_budget_handoff", {
                sessionID: sid,
                providerID: ev?.model?.providerID ?? null,
                modelID: ev?.model?.id ?? null,
                beforeTokens: stats.beforeTokens,
                afterTokens: stats.afterTokens,
                limitTokens: stats.limitTokens,
                handoffPath: handoffPath || null,
                autoCompactScheduled: willCompact,
                compactAttempt: nextState.compacts,
              });
            }
          }

          if (stats.changed || stats.overProtectedBudget || (sid && !shared.loggedSessions.has(sid))) {
            if (sid) {
              if (shared.loggedSessions.size > 500) shared.loggedSessions.clear();
              shared.loggedSessions.add(sid);
            }
            log("context_guard_checked", {
              sessionID: sid || null,
              providerID: ev?.model?.providerID ?? null,
              modelID: ev?.model?.id ?? null,
              limitTokens: stats.limitTokens,
              beforeTokens: stats.beforeTokens,
              afterTokens: stats.afterTokens,
              dedupCount: stats.dedupCount,
              prunedCount: stats.prunedCount,
              overProtectedBudget: stats.overProtectedBudget,
            });
          }
        } catch (err) {
          log("context_hook_error", { error: String(err?.message || err) });
        }
      });

      // Provider-agnostic "compaction" hook (no providerID filter)
      await ctx.session.hook("compaction", async (ev) => {
        if (disposed || !ev) return;
        try {
          const sid = ev?.sessionID || "";
          if (sid) {
            if (shared.compactedSessions.size > 500) shared.compactedSessions.clear();
            shared.compactedSessions.add(sid);
          }
          const cfg = readOpenCodeConfigCached(shared.opencodeCfgCache);
          const limitTokens = resolveInputLimitTokens(ev, cfg);
          const stats = pruneContextMessages(ev, { limitTokens });
          const { directory: workspaceDir } = await resolveSessionMeta(ev);
          const tasksSummary = parseTasksSummaryFromDisk(workspaceDir);
          const pinText = buildCompactionPinBlock(workspaceDir, tasksSummary);
          const injected = injectSystemPin(ev, pinText);
          log("compaction_guard_applied", {
            sessionID: sid || null,
            providerID: ev?.model?.providerID ?? null,
            modelID: ev?.model?.id ?? null,
            injected,
            dedupCount: stats.dedupCount,
            prunedCount: stats.prunedCount,
          });
        } catch (err) {
          log("compaction_hook_error", { error: String(err?.message || err) });
        }
      });
    }

    log("plugin_setup", {
      pluginId: PLUGIN_ID,
      directory: fallbackDir || null,
      appVersion: ctx?.app?.version ?? null,
    });

    return () => {
      disposed = true;
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
    };
  },
};
