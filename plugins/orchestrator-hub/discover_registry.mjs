// Dynamic capability discovery & verified memory store for orchestrator-hub (SEP-1821 / ARD inspired)
// Zero hardcoding: scans live OpenCode plugins, skills SKILL.md headers, commands, visible models, and local ports.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HUB, MODEL_NOTES } from "./hub_config.mjs";

const OPENCODE_DIR = path.join(os.homedir(), ".config", "opencode");
const DEFAULT_CAP_MEMORY_PATH = path.join(OPENCODE_DIR, "discovered_capabilities.json");
const MEMORY_NOTES_PATH = path.join(OPENCODE_DIR, "MEMORY_NOTES.md");
const CAP_CACHE_PATH = process.env.ORCHESTRATOR_CAP_CACHE_PATH || path.join(OPENCODE_DIR, "plugins", "orchestrator-hub", "capabilities-cache.json");
const HEALTH_TTL_MS = 30_000; // 30s freshness for /health probes
const MODELS_TTL_MS = 15 * 60_000; // 15m freshness for /v1/models capabilities

const DEFAULT_PROBE_PORTS = HUB.probePorts;
const BANNED_PORTS = new Set(HUB.bannedPorts);

// Vision and image_gen flags come from model_capabilities.json.
export const MODEL_CAPS = MODEL_NOTES.models || {};

function splitQueryWords(query) {
  return String(query || "")
    .toLowerCase()
    .split(/[\s,،;|+_/-]+/)
    .filter(Boolean);
}

function matchesAnyWord(text, words) {
  if (!words.length) return true;
  const s = String(text || "").toLowerCase();
  return words.some((w) => s.includes(w));
}

function readOpencodePorts() {
  const ports = new Set();
  try {
    const raw = fs.readFileSync(path.join(OPENCODE_DIR, "opencode.json"), "utf8");
    const re = /(?:127\.0\.0\.1|localhost):(\d{2,5})/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const p = Number(m[1]);
      if (Number.isInteger(p) && p > 0 && p <= 65535 && !BANNED_PORTS.has(p)) ports.add(p);
    }
  } catch { /* non-fatal */ }
  return ports;
}

function loadCapCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CAP_CACHE_PATH, "utf8"));
    if (raw && typeof raw === "object") return { health: raw.health || {}, models: raw.models || {} };
  } catch { /* non-fatal */ }
  return { health: {}, models: {} };
}

function saveCapCache(cache) {
  try {
    fs.mkdirSync(path.dirname(CAP_CACHE_PATH), { recursive: true });
    const tmp = `${CAP_CACHE_PATH}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, CAP_CACHE_PATH);
  } catch { /* non-fatal */ }
}

async function fetchJson(url, timeoutMs = 1500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    const txt = await res.text();
    let json = null;
    try { json = JSON.parse(txt); } catch { /* not json */ }
    return { ok: res.ok, status: res.status, json, text: json ? "" : txt.slice(0, 40) };
  } catch {
    return { ok: false, status: 0, json: null, text: "" };
  } finally {
    clearTimeout(t);
  }
}

function lookupModelCaps(id) {
  if (MODEL_CAPS[id]) return MODEL_CAPS[id];
  const s = String(id || "");
  const tail2 = s.split("/").slice(-2).join("/");
  for (const [k, v] of Object.entries(MODEL_CAPS)) {
    const kParts = k.split("/");
    const kNoPrefix = kParts.slice(1).join("/");
    if (kNoPrefix && kNoPrefix === s) return v;
    if (s.includes("/") && k.endsWith("/" + s)) return v;
    if (tail2.includes("/") && kParts.slice(-2).join("/") === tail2) return v;
  }
  return null;
}

function annotateModelCaps(ids) {
  return (Array.isArray(ids) ? ids : []).map((id) => {
    const caps = lookupModelCaps(id);
    return {
      id,
      vision: caps ? Boolean(caps.vision) : null,
      image_gen: caps ? Boolean(caps.image_gen) : null,
      role: caps && caps.role ? caps.role : null,
    };
  });
}

// Merges /health (TTL 30s) + /v1/models (TTL 15m) per port via plugins/orchestrator-hub/capabilities-cache.json
export async function getCachedCapabilities(port, { healthTtlMs = HEALTH_TTL_MS, modelsTtlMs = MODELS_TTL_MS, shared = null } = {}) {
  const now = Date.now();
  const cache = shared && typeof shared === "object" ? shared : loadCapCache();
  if (!cache.health) cache.health = {};
  if (!cache.models) cache.models = {};
  const key = String(port);
  let dirty = false;

  let health = cache.health[key];
  if (!health || now - (health.ts || 0) > healthTtlMs) {
    const url = HUB.livenessPorts.includes(port)
      ? `http://127.0.0.1:${port}/health/liveliness`
      : `http://127.0.0.1:${port}/health`;
    const r = await fetchJson(url);
    let service = "";
    if (r.ok) {
      if (r.json) service = r.json.service || r.json.display_name || r.json.provider_id || "";
      else service = r.text;
    }
    health = { ts: now, alive: r.ok, status: r.status, service };
    cache.health[key] = health;
    dirty = true;
  }

  let models = cache.models[key];
  if (health.alive && (!models || now - (models.ts || 0) > modelsTtlMs)) {
    const r = await fetchJson(`http://127.0.0.1:${port}/v1/models`, 2500);
    const ids = r.ok && r.json && Array.isArray(r.json.data)
      ? r.json.data.map((m) => m && m.id).filter(Boolean)
      : [];
    models = { ts: now, ids };
    cache.models[key] = models;
    dirty = true;
  }

  if (dirty) {
    if (shared && typeof shared === "object") shared.__dirty = true;
    else saveCapCache(cache);
  }
  return {
    port,
    alive: Boolean(health.alive),
    status: health.status || 0,
    service: health.service || "",
    models: annotateModelCaps(models ? models.ids : []),
  };
}

function parseSkillHeader(skillMdPath) {
  try {
    const raw = fs.readFileSync(skillMdPath, "utf8").slice(0, 1500);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) return { name: path.basename(path.dirname(skillMdPath)), description: "" };
    const nameM = fm[1].match(/^name:\s*(.+)$/m);
    const descM = fm[1].match(/^description:\s*(?:>-\s*\r?\n\s*)?([\s\S]*?)(?=\n[a-z_]+:|\s*$)/i);
    return {
      name: (nameM ? nameM[1].trim() : path.basename(path.dirname(skillMdPath))).replace(/^["']|["']$/g, ""),
      description: (descM ? descM[1].replace(/\s+/g, " ").trim() : "").slice(0, 180),
    };
  } catch {
    return null;
  }
}

export function scanInstalledCapabilities({ query = "", extraSkillsDir = null } = {}) {
  const words = splitQueryWords(query);
  const matchesQ = (s) => matchesAnyWord(s, words);

  const plugins = [];
  const pluginsDir = path.join(OPENCODE_DIR, "plugins");
  try {
    for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const idxPath = path.join(pluginsDir, ent.name, "index.js");
      let buildId = "";
      let desc = "";
      if (fs.existsSync(idxPath)) {
        const head = fs.readFileSync(idxPath, "utf8").slice(0, 1200);
        const bm = head.match(/PLUGIN_BUILD_ID\s*=\s*["']([^"']+)["']/);
        if (bm) buildId = bm[1];
        desc = head
          .split(/\r?\n/)
          .filter((l) => l.trim().startsWith("//"))
          .slice(0, 4)
          .map((l) => l.replace(/^\s*\/\/\s?/, "").trim())
          .join(" ")
          .slice(0, 180);
      }
      if (matchesQ(ent.name) || matchesQ(desc)) {
        plugins.push({ id: ent.name, buildId, summary: desc });
      }
    }
  } catch { /* non-fatal */ }

  const skills = [];
  const skillRoots = [
    path.join(OPENCODE_DIR, "skills"),
    path.join(os.homedir(), ".agents", "skills"),
  ];
  if (extraSkillsDir) skillRoots.push(extraSkillsDir);
  const seenSkills = new Set();
  for (const sRoot of skillRoots) {
    try {
      if (!fs.existsSync(sRoot)) continue;
      for (const ent of fs.readdirSync(sRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const sm = path.join(sRoot, ent.name, "SKILL.md");
        if (!fs.existsSync(sm)) continue;
        const hdr = parseSkillHeader(sm);
        if (!hdr || seenSkills.has(hdr.name)) continue;
        seenSkills.add(hdr.name);
        if (matchesQ(hdr.name) || matchesQ(hdr.description)) {
          skills.push({ ...hdr, path: sm });
        }
      }
    } catch { /* non-fatal */ }
  }

  const commands = [];
  const cmdDir = path.join(OPENCODE_DIR, "commands");
  try {
    if (fs.existsSync(cmdDir)) {
      for (const fn of fs.readdirSync(cmdDir)) {
        if (!fn.endsWith(".md")) continue;
        const cname = "/" + fn.replace(/\.md$/i, "");
        if (matchesQ(cname)) commands.push(cname);
      }
    }
  } catch { /* non-fatal */ }

  const agents = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(OPENCODE_DIR, "opencode.json"), "utf8"));
    for (const [k, v] of Object.entries(cfg.agents || {})) {
      const desc = String(v?.description || "").slice(0, 140);
      if (matchesQ(k) || matchesQ(desc) || matchesQ(v?.model)) {
        agents.push({ id: k, mode: v?.mode || "unknown", model: v?.model || "default", description: desc });
      }
    }
  } catch { /* non-fatal */ }

  return { plugins, skills, commands, agents };
}

export async function probeLiveLocalPorts(ports = null) {
  const merged = new Set(DEFAULT_PROBE_PORTS);
  for (const p of readOpencodePorts()) merged.add(p);
  if (Array.isArray(ports)) for (const p of ports) merged.add(Number(p));
  const target = [...merged].filter((p) => Number.isInteger(p) && !BANNED_PORTS.has(p));
  const shared = loadCapCache();
  const results = await Promise.all(target.map((port) => getCachedCapabilities(port, { shared })));
  if (shared.__dirty) {
    delete shared.__dirty;
    saveCapCache({ health: shared.health, models: shared.models });
  }
  return results.sort((a, b) => a.port - b.port);
}

export function createDiscoveryMemoryStore(filePath = DEFAULT_CAP_MEMORY_PATH) {
  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return raw && typeof raw === "object" && Array.isArray(raw.entries) ? raw : { version: "1.0", entries: [] };
    } catch {
      return { version: "1.0", entries: [] };
    }
  }

  function save(store) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
  }

  return {
    recall(query = "") {
      const store = load();
      const words = splitQueryWords(query);
      return words.length
        ? store.entries.filter((e) =>
            matchesAnyWord(`${e.key} ${e.capability} ${e.how_to_use} ${e.source}`, words),
          )
        : store.entries;
    },
    remember({ key, capability, how_to_use, source = "agent_discovery", verified = false, appendNote = false }) {
      const cleanKey = String(key || "").trim();
      if (!cleanKey) throw new Error("key is required");
      const store = load();
      const now = new Date().toISOString();
      const entry = {
        key: cleanKey,
        capability: String(capability || "").trim(),
        how_to_use: String(how_to_use || "").trim(),
        source: String(source || "agent_discovery").trim(),
        verified: Boolean(verified),
        updated_at: now,
      };
      const idx = store.entries.findIndex((e) => e.key === cleanKey);
      if (idx >= 0) store.entries[idx] = { ...store.entries[idx], ...entry };
      else store.entries.push(entry);
      save(store);
      if (appendNote && entry.capability) {
        try {
          fs.appendFileSync(
            MEMORY_NOTES_PATH,
            `\n- **[DISCOVERED:${cleanKey}]** ${entry.capability} — \`${entry.how_to_use}\` (${verified ? "verified" : "unverified"}, ${now.slice(0, 10)})`,
            "utf8",
          );
        } catch { /* non-fatal */ }
      }
      return entry;
    },
  };
}
