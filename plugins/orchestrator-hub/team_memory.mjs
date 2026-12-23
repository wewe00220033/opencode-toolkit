// Team memory & smart preset helper for orchestrator-hub.
// Persists last-used flexible team configurations (zero secrets, atomic writes)
// so the Orchestrator can ask "نفس التشكيلة اللي فاتت ولا نغيّر حاجة؟" between tasks.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HUB } from "./hub_config.mjs";

export const DEFAULT_MEMORY_FILE = path.join(
  os.homedir(),
  ".config",
  "opencode",
  "orchestrator_memory.json",
);

const VALID_MODES = new Set([
  "chat_only",
  "parallel_consult",
  "single_role",
  "top_only",
  "plan_review_only",
  "full_autonomous",
  "custom",
]);

function normalizeProjectKey(projectDir) {
  const raw = String(projectDir || "").trim();
  if (!raw) return "";
  return raw.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function clampRounds(value, fallback = 5) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(20, n));
}

function clampCount(value, fallback = 1) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(10, n));
}

function sanitizeWorkers(rawWorkers) {
  if (!Array.isArray(rawWorkers)) return [];
  const out = [];
  for (const w of rawWorkers.slice(0, 12)) {
    if (!w || typeof w !== "object") continue;
    const agent = String(w.agent || "").trim();
    if (!agent) continue;
    const model = String(w.model || "").trim();
    const roleLabel = String(w.role_label || "").trim().slice(0, 60);
    out.push({
      agent,
      ...(model ? { model } : {}),
      count: clampCount(w.count, 1),
      ...(roleLabel ? { role_label: roleLabel } : {}),
    });
  }
  return out;
}

function sanitizePreset(rawPreset, existing = null) {
  const src = rawPreset && typeof rawPreset === "object" ? rawPreset : {};
  const modeRaw = String(src.mode || existing?.mode || "full_autonomous").trim();
  const mode = VALID_MODES.has(modeRaw) ? modeRaw : "custom";
  const managerEnabled = typeof src.manager_enabled === "boolean"
    ? src.manager_enabled
    : (typeof existing?.manager_enabled === "boolean" ? existing.manager_enabled : mode !== "single_role" && mode !== "chat_only");

  return {
    mode,
    president_model: String(src.president_model ?? existing?.president_model ?? "").trim(),
    manager_enabled: managerEnabled,
    manager_model: String(src.manager_model ?? existing?.manager_model ?? "").trim(),
    workers: Array.isArray(src.workers) ? sanitizeWorkers(src.workers) : sanitizeWorkers(existing?.workers || []),
    rounds_per_task: clampRounds(src.rounds_per_task ?? existing?.rounds_per_task, 5),
    notes: String(src.notes ?? existing?.notes ?? "").trim().slice(0, 240),
    updated_at: new Date().toISOString(),
  };
}

function flattenVisibleIds(visibleRes) {
  const ids = [];
  for (const [pid, pinfo] of Object.entries(visibleRes?.visible_by_provider || {})) {
    for (const m of pinfo?.models || []) {
      ids.push(String(m.full_id || `${pid}/${m.modelID}`));
    }
  }
  return ids;
}

function pickModel(visibleIds, preferredOrder, fallback = "") {
  if (!Array.isArray(visibleIds) || visibleIds.length === 0) return fallback;
  for (const pref of preferredOrder) {
    const exact = visibleIds.find((id) => id === pref);
    if (exact) return exact;
    const partial = visibleIds.find((id) => id.toLowerCase().includes(pref.toLowerCase()));
    if (partial) return partial;
  }
  return visibleIds[0] || fallback;
}

export function suggestTeamPreset({ taskSize = "medium", visibleRes = null } = {}) {
  const ids = flattenVisibleIds(visibleRes);
  const pres = pickModel(ids, [HUB.presidentModel, HUB.managerModel].filter(Boolean));
  const mgr = pickModel(ids, [HUB.managerModel, HUB.presidentModel].filter(Boolean));
  const wrk = pickModel(ids, [HUB.defaultModel].filter(Boolean));

  const size = String(taskSize || "medium").trim().toLowerCase();
  if (size === "chat" || size === "chat_only") {
    return {
      mode: "chat_only",
      president_model: pres,
      manager_enabled: false,
      manager_model: "",
      workers: [],
      rounds_per_task: 1,
      reason: "دردشة أو استشارة سريعة بدون عمال وبدون لمس ملفات.",
    };
  }
  if (size === "consult" || size === "parallel_consult") {
    return {
      mode: "parallel_consult",
      president_model: pres,
      manager_enabled: true,
      manager_model: mgr,
      workers: [
        { agent: "council-researcher", model: wrk, count: 1, role_label: "بحث/رأي موازي" },
      ],
      rounds_per_task: 1,
      reason: "استشارة أو بحث متوازي لنفس سؤالك: كل طرف يجاوب من زاويته والنتيجة خلاصة واحدة.",
    };
  }
  if (size === "small" || size === "single") {
    return {
      mode: "single_role",
      president_model: pres,
      manager_enabled: false,
      manager_model: "",
      workers: [
        { agent: "council-executor", model: wrk, count: 1, role_label: "منفذ مباشر" },
      ],
      rounds_per_task: 3,
      reason: "مهمة صغيرة: وكيل واحد مباشر من الرئيس بدون مدير لتقليل الوقت.",
    };
  }
  if (size === "large" || size === "full") {
    return {
      mode: "full_autonomous",
      president_model: pres,
      manager_enabled: true,
      manager_model: mgr,
      workers: [
        { agent: "council-planner", model: wrk, count: 1, role_label: "مخطط" },
        { agent: "council-executor", model: wrk, count: 1, role_label: "منفذ" },
        { agent: "council-reviewer", model: wrk, count: 2, role_label: "مراجع ناقد" },
      ],
      rounds_per_task: 5,
      reason: "مشروع كبير أو خطة كاملة: مدير + مخطط + منفذ + مراجعين بحد 5 جولات/مهمة.",
    };
  }
  return {
    mode: "full_autonomous",
    president_model: pres,
    manager_enabled: true,
    manager_model: mgr,
    workers: [
      { agent: "council-executor", model: wrk, count: 1, role_label: "منفذ" },
      { agent: "council-reviewer", model: wrk, count: 1, role_label: "مراجع" },
    ],
    rounds_per_task: 5,
    reason: "تشكيلة متوازنة لمهمة متوسطة: مدير + منفذ + مراجع بحد 5 جولات/مهمة.",
  };
}

export function formatPresetSummary(preset, label = "التشكيلة المحفوظة") {
  if (!preset || typeof preset !== "object") {
    return `🧩 ${label}: مفيش تشكيلة محفوظة بعد.`;
  }
  const lines = [
    `🧩 ${label} (${preset.mode || "custom"} | حد الجولات: ${preset.rounds_per_task || 5}/مهمة):`,
    `- الرئيس: ${preset.president_model || "موديل الجلسة الحالي"}`,
    preset.manager_enabled
      ? `- المدير (council-manager): ${preset.manager_model || "الافتراضي"}`
      : `- المدير: بدون مدير (تواصل مباشر)`,
  ];
  if (Array.isArray(preset.workers) && preset.workers.length > 0) {
    for (const w of preset.workers) {
      const cnt = w.count > 1 ? ` ×${w.count}` : "";
      const role = w.role_label ? ` (${w.role_label})` : "";
      lines.push(`- ${w.agent}${cnt}${role}: ${w.model || "الافتراضي"}`);
    }
  } else {
    lines.push("- العمال: بدون عمال");
  }
  if (preset.notes) lines.push(`- ملاحظة: ${preset.notes}`);
  return lines.join("\n");
}

function emptyStoreData() {
  return { version: 1, global_last: null, by_project: {} };
}

export function createTeamMemoryStore({ filePath = DEFAULT_MEMORY_FILE } = {}) {
  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (raw && typeof raw === "object") {
        return {
          version: 1,
          global_last: raw.global_last && typeof raw.global_last === "object" ? raw.global_last : null,
          by_project: raw.by_project && typeof raw.by_project === "object" ? raw.by_project : {},
        };
      }
    } catch {
      // missing or unreadable -> fresh store
    }
    return emptyStoreData();
  }

  function persist(data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  }

  return {
    filePath,
    load,
    get({ projectDir = "" } = {}) {
      const data = load();
      const key = normalizeProjectKey(projectDir);
      if (key && data.by_project[key]) {
        return { source: "project", project_key: key, preset: data.by_project[key] };
      }
      if (data.global_last) {
        return { source: "global", project_key: key || null, preset: data.global_last };
      }
      return { source: "none", project_key: key || null, preset: null };
    },
    save({ projectDir = "", preset = {} } = {}) {
      const data = load();
      const key = normalizeProjectKey(projectDir);
      const prev = (key && data.by_project[key]) || data.global_last || null;
      const saved = sanitizePreset(preset, prev);
      data.global_last = saved;
      if (key) {
        const keys = Object.keys(data.by_project);
        if (keys.length >= 40 && !data.by_project[key]) {
          delete data.by_project[keys[0]];
        }
        data.by_project[key] = saved;
      }
      persist(data);
      return { source: key ? "project" : "global", project_key: key || null, preset: saved };
    },
    clear({ projectDir = "" } = {}) {
      const data = load();
      const key = normalizeProjectKey(projectDir);
      if (key) {
        delete data.by_project[key];
      } else {
        data.global_last = null;
        data.by_project = {};
      }
      persist(data);
      return { ok: true, cleared: key || "all" };
    },
  };
}
