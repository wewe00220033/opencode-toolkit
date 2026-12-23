// OpenCode Server Plugin: universal-task-loop
// Provider-agnostic (NO providerID filter): drives disk-backed TASKS.md loops safely
// across ALL providers using explicit user-consent arming, generation fencing, and circuit breakers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_COMPACTION_LIMIT,
  DEFAULT_MAX_CONTINUATIONS,
  DEFAULT_MAX_PARTIAL_RESUMES,
  DEFAULT_NO_PROGRESS_LIMIT,
  DEFAULT_REPEATED_ERROR_LIMIT,
  DEFAULT_SAME_TASK_LIMIT,
  PLUGIN_BUILD_ID,
  PLUGIN_ID,
  buildContinuationPrompt,
  buildFinalCardPrompt,
  buildPartialResumePrompt,
  buildStopNotice,
  computeWorkspaceFingerprint,
  evaluateIdleDecision,
  evaluatePartialCutoffResume,
  extractTextFromMessage,
  isAuthorizedForTaskLoop,
  normalizeDirectory,
  parseTasksLedger,
  readTasksFile,
  resolveProjectDirForTasks,
  recordCompactionEvent,
  resolveTasksPath,
  unwrapData,
} from "./loop_core.mjs";
import {
  WRITE_TOOLS,
  createTasksLock,
  lockedMessage,
  shellWritesTasks,
  tasksFilesWrittenBy,
} from "./tasks_lock.mjs";

const MAX_LOG_BYTES = 1024 * 1024;
const MAX_STATE_SESSIONS = 60;
const EVENT_TYPES = [
  "session.execution.failed",
  "session.execution.interrupted",
  "session.interrupted",
  "session.aborted",
  "session.compaction.ended",
  "session.compacted",
  "form.created",
];

function stateFilePath() {
  return process.env.UNIVERSAL_TASK_LOOP_STATE
    || path.join(os.homedir(), ".config", "opencode", "task_loop_state.json");
}

function makeLogger() {
  const file = process.env.UNIVERSAL_TASK_LOOP_LOG
    || path.join(os.homedir(), ".config", "opencode", "task_loop.log");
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

function loadPersistedStates() {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFilePath(), "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function savePersistedStates(map) {
  try {
    const entries = Object.entries(map);
    const trimmed = entries.length > MAX_STATE_SESSIONS
      ? Object.fromEntries(entries.slice(-MAX_STATE_SESSIONS))
      : map;
    const fp = stateFilePath();
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify(trimmed, null, 2), "utf8");
  } catch { /* non-fatal */ }
}

function rememberId(set, id, max = 500) {
  if (!id) return;
  if (set.size >= max) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
  set.add(id);
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    let disposed = false;
    const log = makeLogger();
    const shared = (globalThis.__universalTaskLoopShared = globalThis.__universalTaskLoopShared || {
      activeSessions: new Set(),
      handledMsgIds: new Set(),
      sessionStates: loadPersistedStates(),
      subscribers: new Map(),
      eventOwner: null,
    });
    // Added separately: a hot reload keeps the older shared object alive.
    shared.lock ??= createTasksLock();
    shared.roots ??= new Map(); // session -> { id, directory, title } of its root session
    shared.wantsTasks ??= new Map(); // root session -> did the owner's last message ask to run TASKS.md?

    const instanceToken = Symbol("task-loop-instance");
    const setupDir = ctx?.location?.directory || ctx?.location?.project?.directory || "";
    const abortController = new AbortController();

    function getState(sid) {
      if (!shared.sessionStates[sid]) {
        shared.sessionStates[sid] = {
          generation: 1,
          lastRealUserMsgId: "",
          abortedAtGen: false,
          failedAtGen: false,
          formAtGen: false,
          authorizedForTaskLoop: false,
          preferArabic: false,
          compactions: 0,
          lastCompactionTs: 0,
          lastCompactionEvId: "",
          lastFingerprint: "",
          noProgressTicks: 0,
          lastFirstOpenTask: "",
          sameTaskTicks: 0,
          peakOpenTasks: 0,
          lastErrorSig: "",
          errorTicks: 0,
        };
      }
      return shared.sessionStates[sid];
    }

    function markEventFlag(sid, flag) {
      if (!sid) return;
      const st = getState(sid);
      st[flag] = true;
      savePersistedStates(shared.sessionStates);
    }

    function incrementCompaction(sid, ev = null) {
      if (!sid) return;
      const st = getState(sid);
      if (recordCompactionEvent(st, ev)) {
        savePersistedStates(shared.sessionStates);
      }
    }

    function releaseLock(sid, why) {
      if (sid && shared.lock.release(sid) > 0) log("tasks_lock_released", { sessionID: sid, why });
    }

    /** Subagents work on behalf of the session that spawned them, so the lock belongs to the root session. */
    async function rootOf(sessionID) {
      const known = shared.roots.get(sessionID);
      if (known) return known;
      let id = sessionID;
      let session = null;
      for (let hop = 0; hop < 10; hop++) {
        session = unwrapData(await ctx.session.get({ sessionID: id }));
        if (!session?.parentID) break;
        id = session.parentID;
      }
      const root = { id, directory: session?.directory || setupDir, title: session?.title || "" };
      if (shared.roots.size > 500) shared.roots.clear();
      shared.roots.set(sessionID, root);
      return root;
    }

    async function askedToRunTasks(root, tasksPath) {
      if (shared.wantsTasks.has(root.id)) return shared.wantsTasks.get(root.id);
      const raw = await ctx.session.context({ sessionID: root.id });
      const messages = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : []);
      const lastUser = messages.findLast((m) => m?.type === "user");
      const ledger = parseTasksLedger(readTasksFile(path.dirname(tasksPath)) ?? undefined);
      const wants = lastUser
        ? isAuthorizedForTaskLoop(extractTextFromMessage(lastUser), ledger)
        : Boolean(shared.sessionStates[root.id]?.authorizedForTaskLoop);
      if (shared.wantsTasks.size > 500) shared.wantsTasks.clear();
      shared.wantsTasks.set(root.id, wants);
      return wants;
    }

    /** Refuses a write when another session is already working on the same TASKS.md. Throwing sends the text to the model. */
    async function guardWrite(e) {
      const isWrite = WRITE_TOOLS.has(e?.tool);
      const isTasksShell = e?.tool === "shell" && shellWritesTasks(e?.input?.command);
      if (!e?.sessionID) return;
      let refused = null;
      try {
        const known = shared.roots.get(e.sessionID);
        if (known) shared.lock.touch(known.id);
        if (!isWrite && !isTasksShell) return;
        const root = await rootOf(e.sessionID);
        const targets = isWrite ? tasksFilesWrittenBy(e.tool, e.input, root.directory) : [];
        if (targets.length === 0) {
          const own = resolveTasksPath(root.directory);
          if (own && (isTasksShell || await askedToRunTasks(root, own))) targets.push(own);
        }
        for (const target of targets) {
          const res = shared.lock.acquire(target, root.id, { title: root.title });
          if (res.ok) continue;
          if (res.conflict) {
            refused = lockedMessage(res.lease);
            log("tasks_lock_refused_write", { sessionID: e.sessionID, root: root.id, holder: res.lease.owner, tool: e.tool });
            break;
          }
          // A broken lock file must not stop ordinary editing; the automatic loop stays strict (see below).
          log("tasks_lock_unavailable", { sessionID: e.sessionID, error: res.error });
        }
      } catch (err) {
        log("tasks_lock_hook_error", { sessionID: e.sessionID, error: String(err?.message || err) });
      }
      if (refused) throw new Error(refused);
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
              const sid = ev?.data?.sessionID || ev?.sessionID || ev?.data?.form?.sessionID;
              if (!sid) continue;
              if (!ev.type.startsWith("session.compact") && ev.type !== "form.created") releaseLock(sid, ev.type);
              if (ev?.type === "session.execution.failed") markEventFlag(sid, "failedAtGen");
              else if (ev?.type === "session.execution.interrupted" || ev?.type === "session.interrupted" || ev?.type === "session.aborted") markEventFlag(sid, "abortedAtGen");
              else if (ev?.type === "form.created") markEventFlag(sid, "formAtGen");
              else if (ev?.type === "session.compaction.ended" || ev?.type === "session.compacted") incrementCompaction(sid, ev);
            }
          } catch (err) {
            if (!disposed && !abortController.signal.aborted) {
              log("event_stream_error", { error: String(err?.message || err) });
            }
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

    async function handleIdle(ev) {
      const sessionID = ev?.sessionID;
      if (disposed || !sessionID) return;
      if (Array.isArray(ev?.background) && ev.background.length > 0) return;
      if (shared.activeSessions.has(sessionID)) return;

      shared.activeSessions.add(sessionID);
      try {
        const session = unwrapData(await ctx.session.get({ sessionID }));
        const sessionDir = typeof session?.directory === "string" && session.directory ? session.directory : "";
        // Avoid cross-workspace interference if multiple Desktop projects are open simultaneously
        if (sessionDir && setupDir && normalizeDirectory(sessionDir) !== normalizeDirectory(setupDir)) {
          return;
        }
        const workspaceDir = sessionDir || setupDir;
        const rawCtx = await ctx.session.context({ sessionID });
        const messages = Array.isArray(rawCtx) ? rawCtx : (Array.isArray(rawCtx?.data) ? rawCtx.data : []);
        if (messages.length === 0) return;

        // Provider-agnostic auto-resume when a bridge/proxy returns PARTIAL_STREAM_CUTOFF (even without TASKS.md)
        const stPre = getState(sessionID);
        if (!stPre.abortedAtGen && !stPre.failedAtGen && !stPre.formAtGen) {
          const partialDec = evaluatePartialCutoffResume({
            messages,
            session,
            handledMsgIds: shared.handledMsgIds,
            maxResumes: DEFAULT_MAX_PARTIAL_RESUMES,
          });
          if (partialDec.action === "resume_partial" && typeof ctx?.session?.synthetic === "function") {
            if (partialDec.msgId) rememberId(shared.handledMsgIds, partialDec.msgId);
            await ctx.session.synthetic({
              sessionID,
              description: partialDec.preferArabic
                ? `🔄 استئناف تلقائي بعد الانقطاع (${partialDec.round}/${partialDec.maxResumes})`
                : `🔄 Partial-cutoff auto-resume (${partialDec.round}/${partialDec.maxResumes})`,
              text: buildPartialResumePrompt(partialDec),
              metadata: {
                source: PLUGIN_ID,
                kind: "partial_resume",
                round: partialDec.round,
                maxResumes: partialDec.maxResumes,
              },
            });
            log("partial_cutoff_auto_resume", {
              sessionID,
              providerID: session?.model?.providerID ?? null,
              modelID: session?.model?.id ?? null,
              round: partialDec.round,
              maxResumes: partialDec.maxResumes,
            });
            return;
          }
        }

        const ledgerText = readTasksFile(workspaceDir);
        if (ledgerText === null) return; // Fast exit when project has no TASKS.md

        // Detect new user generation & reset turn-scoped breakers cleanly
        let lastRealUserIdx = -1;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i]?.type === "user") {
            lastRealUserIdx = i;
            break;
          }
        }
        const lastUserId = lastRealUserIdx >= 0 ? String(messages[lastRealUserIdx].id || `idx:${lastRealUserIdx}`) : "";
        const st = getState(sessionID);
        if (lastUserId && st.lastRealUserMsgId !== lastUserId) {
          st.generation = Number(st.generation || 0) + 1;
          st.lastRealUserMsgId = lastUserId;
          st.abortedAtGen = false;
          st.failedAtGen = false;
          st.formAtGen = false;
          st.authorizedForTaskLoop = false;
          st.preferArabic = false;
          st.compactions = 0;
          st.lastCompactionTs = 0;
          st.lastCompactionEvId = "";
          st.lastFingerprint = "";
          st.noProgressTicks = 0;
          st.lastFirstOpenTask = "";
          st.sameTaskTicks = 0;
          st.peakOpenTasks = 0;
          st.lastErrorSig = "";
          st.errorTicks = 0;
          savePersistedStates(shared.sessionStates);
        }
        const evalGen = st.generation;
        const fp = computeWorkspaceFingerprint(resolveProjectDirForTasks(workspaceDir), ledgerText);

        const decision = evaluateIdleDecision({
          session,
          messages,
          ledgerText,
          workspaceFingerprint: fp,
          sessionState: st,
          handledMsgIds: shared.handledMsgIds,
          config: {
            noProgressLimit: DEFAULT_NO_PROGRESS_LIMIT,
            repeatedErrorLimit: DEFAULT_REPEATED_ERROR_LIMIT,
            compactionLimit: DEFAULT_COMPACTION_LIMIT,
          },
        });

        // The session settled without another round, so the next session may take the tasks.
        const stillWorking = ["has_tool_calls", "last_not_assistant", "duplicate_msg", "waiting_on_form", "child_session"];
        if (decision.action !== "continue" && !stillWorking.includes(decision.reason)) releaseLock(sessionID, decision.reason);

        if (decision.action === "skip") {
          if (decision.reason === "not_authorized_task_run" || decision.reason === "loop_explicitly_off" || decision.reason === "user_aborted") {
            if (st.authorizedForTaskLoop) {
              st.authorizedForTaskLoop = false;
              savePersistedStates(shared.sessionStates);
            }
          }
          if (decision.msgId && decision.reason === "assistant_reported_blocked") {
            rememberId(shared.handledMsgIds, decision.msgId);
          }
          if (decision.reason !== "duplicate_msg") {
            log("loop_idle_skip", {
              sessionID,
              providerID: session?.model?.providerID ?? null,
              reason: decision.reason,
              lastMsgType: messages[messages.length - 1]?.type ?? null,
            });
          }
          return;
        }

        // Generation fence before emitting synthetic continuation/notice
        if (disposed || st.generation !== evalGen || st.abortedAtGen || st.failedAtGen || st.formAtGen) {
          return;
        }
        if (decision.msgId) rememberId(shared.handledMsgIds, decision.msgId);

        if (decision.action === "continue") {
          const lock = shared.lock.acquire(resolveTasksPath(workspaceDir), sessionID, { title: session?.title || "" });
          if (!lock.ok) {
            log("loop_locked_out", { sessionID, holder: lock.lease?.owner ?? null, error: lock.error ?? null });
            if (typeof ctx?.session?.synthetic === "function") {
              const holder = lock.lease ? `${lock.lease.metadata?.title ? `«${lock.lease.metadata.title}» ` : ""}(${lock.lease.owner})` : "";
              await ctx.session.synthetic({
                sessionID,
                id: `msg_task_loop_stop_${sessionID}_${evalGen}_locked`,
                description: decision.preferArabic ? "🔒 المهام مع جلسة تانية" : "🔒 Tasks held by another session",
                text: buildStopNotice({ ...decision, reason: lock.conflict ? "locked_by_other_session" : "lock_unavailable", holder }),
                resume: false,
                metadata: { source: PLUGIN_ID, kind: "stop_notice", reason: "locked_by_other_session" },
              });
            }
            return;
          }
          st.authorizedForTaskLoop = true;
          st.preferArabic = Boolean(decision.preferArabic);
          st.lastFingerprint = decision.fingerprint;
          st.noProgressTicks = decision.noProgressTicks;
          st.lastFirstOpenTask = decision.nextTask;
          st.sameTaskTicks = decision.sameTaskTicks;
          st.peakOpenTasks = decision.peakOpenTasks;
          st.lastErrorSig = decision.errSig;
          st.errorTicks = decision.errorTicks;
          savePersistedStates(shared.sessionStates);

          let activeTraceSummary = "";
          try {
            const entries = globalThis.__orchestratorHubTrace?.entries;
            if (entries instanceof Map && entries.size > 0) {
              const recentChildren = Array.from(entries.values())
                .filter((e) => e.rootID === sessionID || e.parentID === sessionID)
                .slice(-3);
              if (recentChildren.length > 0) {
                activeTraceSummary = recentChildren
                  .map((e) => `${e.agent || "subagent"}(${e.model || "?"}:${e.status || "?"})`)
                  .join(" , ");
              }
            }
          } catch { /* non-fatal */ }

          if (typeof ctx?.session?.synthetic === "function") {
            await ctx.session.synthetic({
              sessionID,
              description: decision.preferArabic
                ? `🔴 متابعة (${decision.round}/${decision.maxContinuations} | مهمة ${decision.sameTaskTicks}/${decision.sameTaskLimit})${activeTraceSummary ? ` | ${activeTraceSummary}` : ""}`
                : `🔴 Task Loop (${decision.round}/${decision.maxContinuations} | task ${decision.sameTaskTicks}/${decision.sameTaskLimit})${activeTraceSummary ? ` | ${activeTraceSummary}` : ""}`,
              text: buildContinuationPrompt({ ...decision, activeTraceSummary }),
              metadata: {
                source: PLUGIN_ID,
                kind: "continue",
                round: decision.round,
                nextTask: decision.nextTask,
                taskRound: decision.sameTaskTicks,
                taskCap: decision.sameTaskLimit,
              },
            });
            log("loop_auto_continue", {
              sessionID,
              providerID: session?.model?.providerID ?? null,
              modelID: session?.model?.id ?? null,
              round: decision.round,
              taskRound: decision.sameTaskTicks,
              taskCap: decision.sameTaskLimit,
              remainingCount: decision.remainingCount,
              nextTask: decision.nextTask,
              activeTraceSummary: activeTraceSummary || null,
            });
          }
          return;
        }

        if (decision.action === "final_card" && typeof ctx?.session?.synthetic === "function") {
          await ctx.session.synthetic({
            sessionID,
            description: decision.preferArabic ? "📊 بطاقة التقدم النهائية" : "Final Progress Card",
            text: buildFinalCardPrompt(decision),
            metadata: { source: PLUGIN_ID, kind: "final_card" },
          });
          log("loop_final_card_nudge", {
            sessionID,
            providerID: session?.model?.providerID ?? null,
            doneCount: decision.doneCount,
          });
          return;
        }

        if (decision.action === "notice_stop" && typeof ctx?.session?.synthetic === "function") {
          await ctx.session.synthetic({
            sessionID,
            id: `msg_task_loop_stop_${sessionID}_${evalGen}_${decision.reason}`,
            description: decision.preferArabic ? "⏹️ إيقاف آمن للوب" : "Safe Task Loop Stop",
            text: buildStopNotice(decision),
            resume: false,
            metadata: { source: PLUGIN_ID, kind: "stop_notice", reason: decision.reason },
          });
          log("loop_breaker_triggered", {
            sessionID,
            providerID: session?.model?.providerID ?? null,
            reason: decision.reason,
            round: decision.round,
          });
        }
      } catch (err) {
        log("task_loop_hook_error", { sessionID, error: String(err?.message || err) });
      } finally {
        shared.activeSessions.delete(sessionID);
      }
    }

    if (typeof ctx?.session?.hook === "function") {
      // Provider-agnostic idle hook (no providerID filter)
      await ctx.session.hook("experimental.idle", handleIdle);
      // A new message can change what the session is allowed to do, so its intent is read again on the next write.
      await ctx.session.hook("prompt", (ev) => { if (ev?.sessionID) shared.wantsTasks.delete(ev.sessionID); });
    }
    if (typeof ctx?.tool?.hook === "function") {
      await ctx.tool.hook("execute.before", guardWrite);
    }

    log("plugin_setup", {
      pluginId: PLUGIN_ID,
      directory: setupDir || null,
      appVersion: ctx?.app?.version ?? null,
    });

    return () => {
      disposed = true;
      abortController.abort();
      shared.subscribers.delete(instanceToken);
      if (shared.eventOwner === instanceToken) {
        shared.eventOwner = null;
        promoteNextSubscriber();
      }
    };
  },
};
