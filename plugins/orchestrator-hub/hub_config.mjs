// Your own choices live in config.json next to this file (copy config.example.json). Without it nothing is assumed.
import fs from "node:fs";

function readJson(url) {
  try {
    const raw = JSON.parse(fs.readFileSync(url, "utf8").replace(/^\uFEFF/, ""));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}
const raw = readJson(new URL(process.env.ORCHESTRATOR_HUB_CONFIG || "./config.json", import.meta.url));
const text = (value) => String(value || "").trim();
const ports = (value) => (Array.isArray(value) ? value.map(Number).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535) : []);

/** Models are written "provider/model". An empty value turns that rule off. */
export const HUB = Object.freeze({
  defaultModel: text(raw.defaultModel),
  fallbackModel: text(raw.fallbackModel),
  presidentModel: text(raw.presidentModel),
  managerModel: text(raw.managerModel),
  probePorts: ports(raw.probePorts),
  livenessPorts: ports(raw.livenessPorts),
  bannedPorts: ports(raw.bannedPorts),
  protectedFolders: Array.isArray(raw.protectedFolders) ? raw.protectedFolders.map(text).filter(Boolean) : [],
});
/** Optional notes about your models: roles, vision, safe concurrency. */
export const MODEL_NOTES = readJson(new URL(process.env.ORCHESTRATOR_HUB_MODELS || "./model_capabilities.json", import.meta.url));

export function sameModel(a, b) {
  return Boolean(b) && String(a || "").toLowerCase() === String(b).toLowerCase();
}
