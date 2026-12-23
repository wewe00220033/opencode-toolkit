// Pure helper for context-guard overflow handoff (>limitTokens protection).
// Writes a compact HANDOFF_LATEST.md only inside existing project workspaces
// (never pollutes unrelated folders) with strict cooldown & retry caps.
import fs from "node:fs";
import path from "node:path";

export const HANDOFF_MARKER = "[CONTEXT_OVERFLOW_HANDOFF]";
export const DEFAULT_HANDOFF_COOLDOWN_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_AUTO_COMPACTS = 2;

export function shouldTriggerHandoff({
  sessionID,
  stats,
  isChild = false,
  stateMap,
  nowMs = Date.now(),
  cooldownMs = DEFAULT_HANDOFF_COOLDOWN_MS,
  maxCompacts = DEFAULT_MAX_AUTO_COMPACTS,
} = {}) {
  if (!sessionID || isChild || !stats) return { trigger: false, reason: "ineligible" };
  if (!stats.overProtectedBudget || !(stats.afterTokens >= stats.limitTokens)) {
    return { trigger: false, reason: "within_budget" };
  }
  const prev = stateMap?.get(sessionID) || { lastAt: 0, compacts: 0, handoffs: 0 };
  if (prev.lastAt > 0 && nowMs - prev.lastAt < cooldownMs) {
    return { trigger: false, reason: "cooldown_active" };
  }
  return {
    trigger: true,
    allowCompact: prev.compacts < maxCompacts,
    attemptNumber: prev.compacts + 1,
    prev,
  };
}

export function buildHandoffMarkdown({
  sessionID,
  providerID,
  modelID,
  stats,
  tasksSummary,
  workspaceDir,
  timestampIso = new Date().toISOString(),
} = {}) {
  const modelLabel = providerID && modelID ? `${providerID}/${modelID}` : (modelID || "unknown");
  const lines = [
    "# 🔄 HANDOFF_LATEST — استئناف تلقائي بعد تجاوز حد السياق",
    "",
    `- **التوقيت:** \`${timestampIso}\``,
    `- **الجلسة السابقة:** \`${sessionID || "unknown"}\``,
    `- **الموديل:** \`${modelLabel}\``,
    `- **السياق:** \`${stats?.beforeTokens ?? "?"}\` -> \`${stats?.afterTokens ?? "?"}\` توكن مقابل الحد \`${stats?.limitTokens ?? "?"}\` (\`overProtectedBudget: true\`)`,
    workspaceDir ? `- **المسار:** \`${workspaceDir}\`` : null,
    "",
  ].filter((l) => l !== null);

  if (tasksSummary?.exists) {
    lines.push("## 📋 ملخص `TASKS.md`");
    lines.push(`- مكتمل: \`${tasksSummary.doneCount ?? 0}\` | مفتوح آلي: \`${tasksSummary.openAutoCount ?? 0}\` | يدوي/متوقف: \`${tasksSummary.manualOrBlockedCount ?? 0}\``);
    if (tasksSummary.firstOpenTask) {
      lines.push(`- أول مهمة مفتوحة: **${tasksSummary.firstOpenTask}**`);
    }
    lines.push("");
  }

  lines.push("## ▶️ برومبت الاستئناف الجاهز (لو فتحت شات جديد)");
  lines.push("```text");
  lines.push(
    "كمّل الشغل من ملف سجل_الشغل/HANDOFF_LATEST.md وTASKS.md من عند أول مهمة مفتوحة بدون إعادة قراءة الملفات الكبيرة كاملة؛ اقرأ فقط نطاق الأسطر المطلوب ثم نفّذ واختبر وحدّث TASKS.md.",
  );
  lines.push("```");
  return lines.join("\n") + "\n";
}

export function buildHandoffPinText({ handoffPath, stats, tasksSummary } = {}) {
  const where = handoffPath ? ` Saved snapshot: ${handoffPath}.` : "";
  const next = tasksSummary?.firstOpenTask ? ` Next open task: ${tasksSummary.firstOpenTask}.` : "";
  return [
    HANDOFF_MARKER,
    `Context after pruning (${stats?.afterTokens ?? "?"} tok) still exceeds safe limit (${stats?.limitTokens ?? "?"} tok).${where}${next}`,
    "Do NOT keep re-reading large files. Write a brief checkpoint to disk, run compaction or tell the user to open a clean new session resuming from HANDOFF_LATEST.md.",
  ].join(" ");
}

const HANDOFF_SUBDIR_SKIP = new Set(["node_modules", "__pycache__", "backups", "backup", "scratch", "dist", "build", "venv"]);

function resolveHandoffProjectDir(workspaceDir, maxSubdirs = 30) {
  if (!workspaceDir || typeof workspaceDir !== "string") return null;
  const worklogDir = path.join(workspaceDir, "سجل_الشغل");
  const tasksPath = path.join(workspaceDir, "TASKS.md");
  const hasRootWorklog = fs.existsSync(worklogDir) && fs.statSync(worklogDir).isDirectory();
  const hasRootTasks = fs.existsSync(tasksPath) && fs.statSync(tasksPath).isFile();
  if (hasRootWorklog || hasRootTasks) return workspaceDir;

  try {
    const entries = fs.readdirSync(workspaceDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !HANDOFF_SUBDIR_SKIP.has(d.name.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, maxSubdirs);
    const hits = [];
    for (const d of entries) {
      const subDir = path.join(workspaceDir, d.name);
      const subWorklog = path.join(subDir, "سجل_الشغل");
      const subTasks = path.join(subDir, "TASKS.md");
      const okW = fs.existsSync(subWorklog) && fs.statSync(subWorklog).isDirectory();
      const okT = fs.existsSync(subTasks) && fs.statSync(subTasks).isFile();
      if (okW || okT) hits.push(subDir);
    }
    if (hits.length === 1) return hits[0];
  } catch {}
  return null;
}

export function writeHandoffFileIfProject(workspaceDir, markdown) {
  if (!workspaceDir || typeof workspaceDir !== "string") return null;
  try {
    const projectDir = resolveHandoffProjectDir(workspaceDir);
    if (!projectDir) return null;
    const worklogDir = path.join(projectDir, "سجل_الشغل");
    fs.mkdirSync(worklogDir, { recursive: true });
    const target = path.join(worklogDir, "HANDOFF_LATEST.md");
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, markdown, "utf8");
    fs.renameSync(tmp, target);
    return target;
  } catch {
    return null;
  }
}
