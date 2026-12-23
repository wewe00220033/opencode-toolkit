// WAL-safe dynamic reader for OpenCode "Manage models" visibility state.
// Zero external dependencies; works in both Node 24/26+ (node:sqlite) and OpenCode Bun runtime.
// NEVER reads, logs, or returns provider apiKey / secret headers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultOpenCodeConfigPath() {
  return path.join(os.homedir(), ".config", "opencode", "opencode.json");
}

export function defaultOpenCodeSqlitePath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "rune-opencode.stable", "opencode.sqlite");
}

export function readModelStateWalSafe(sqlitePath = defaultOpenCodeSqlitePath()) {
  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    return { modelState: {}, walSnapshotUsed: false, warning: `SQLite file not found: ${sqlitePath}` };
  }

  let tmpDir = "";
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-vis-"));
    const dstDb = path.join(tmpDir, "opencode.sqlite");
    fs.copyFileSync(sqlitePath, dstDb);

    let walSnapshotUsed = false;
    for (const suffix of ["-wal", "-shm"]) {
      const side = `${sqlitePath}${suffix}`;
      if (fs.existsSync(side)) {
        fs.copyFileSync(side, path.join(tmpDir, `opencode.sqlite${suffix}`));
        if (suffix === "-wal") walSnapshotUsed = true;
      }
    }

    const db = new DatabaseSync(dstDb);
    try {
      const row = db
        .prepare("SELECT value FROM state WHERE name = 'opencode.global.dat' AND key = 'model'")
        .get();
      const modelState = row && row.value ? JSON.parse(row.value) : {};
      return { modelState, walSnapshotUsed, warning: null };
    } finally {
      db.close();
    }
  } catch (copyErr) {
    try {
      const db = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        const row = db
          .prepare("SELECT value FROM state WHERE name = 'opencode.global.dat' AND key = 'model'")
          .get();
        const modelState = row && row.value ? JSON.parse(row.value) : {};
        return {
          modelState,
          walSnapshotUsed: false,
          warning: `wal_copy_failed_used_readonly: ${copyErr?.message || copyErr}`,
        };
      } finally {
        db.close();
      }
    } catch (roErr) {
      return {
        modelState: {},
        walSnapshotUsed: false,
        warning: `sqlite_read_error: ${copyErr?.message || copyErr} | ${roErr?.message || roErr}`,
      };
    }
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // non-fatal cleanup
      }
    }
  }
}

export function getVisibleModels({
  configPath = defaultOpenCodeConfigPath(),
  sqlitePath = defaultOpenCodeSqlitePath(),
  providerFilter = "",
  searchQuery = "",
} = {}) {
  const rawCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const { modelState, walSnapshotUsed, warning } = readModelStateWalSafe(sqlitePath);

  const disabledProviders = Array.isArray(rawCfg?.disabled_providers)
    ? rawCfg.disabled_providers.map((p) => String(p)).filter(Boolean).sort()
    : [];
  const disabledSet = new Set(disabledProviders);

  const visMap = new Map();
  for (const entry of Array.isArray(modelState?.user) ? modelState.user : []) {
    if (!entry || typeof entry !== "object") continue;
    const pid = String(entry.providerID || "").trim();
    const mid = String(entry.modelID || "").trim();
    const vis = String(entry.visibility || "").trim().toLowerCase();
    if (pid && mid && (vis === "show" || vis === "hide")) {
      visMap.set(`${pid}::${mid}`, vis);
    }
  }

  const favorites = (Array.isArray(modelState?.favorite) ? modelState.favorite : [])
    .filter((x) => x && x.providerID && x.modelID)
    .map((x) => `${x.providerID}/${x.modelID}`);
  const favSet = new Set(favorites);

  const recent = (Array.isArray(modelState?.recent) ? modelState.recent : [])
    .filter((x) => x && x.providerID && x.modelID)
    .map((x) => `${x.providerID}/${x.modelID}`);

  const variants = modelState?.variant && typeof modelState.variant === "object"
    ? { ...modelState.variant }
    : {};

  const provFilterL = String(providerFilter || "").trim().toLowerCase();
  const searchL = String(searchQuery || "").trim().toLowerCase();

  const visibleByProvider = {};
  const visibleFlat = [];
  let hiddenCount = 0;

  const providersCfg = rawCfg?.provider && typeof rawCfg.provider === "object" ? rawCfg.provider : {};
  for (const [pid, pdata] of Object.entries(providersCfg)) {
    if (!pdata || typeof pdata !== "object") continue;
    const modelsObj = pdata.models && typeof pdata.models === "object" ? pdata.models : {};
    if (disabledSet.has(pid)) {
      hiddenCount += Object.keys(modelsObj).length;
      continue;
    }

    const pName = String(pdata.name || pid);
    const visibleItems = [];

    for (const [mid, mdata] of Object.entries(modelsObj)) {
      const vis = visMap.get(`${pid}::${mid}`) || "show";
      if (vis === "hide") {
        hiddenCount += 1;
        continue;
      }
      const mInfo = mdata && typeof mdata === "object" ? mdata : {};
      const mName = String(mInfo.name || mid);
      const fullId = `${pid}/${mid}`;

      if (
        provFilterL &&
        !pid.toLowerCase().includes(provFilterL) &&
        !pName.toLowerCase().includes(provFilterL)
      ) {
        continue;
      }
      if (
        searchL &&
        ![pid, pName, mid, mName, fullId].some((s) => s.toLowerCase().includes(searchL))
      ) {
        continue;
      }

      const item = {
        full_id: fullId,
        providerID: pid,
        modelID: mid,
        name: mName,
        favorite: favSet.has(fullId),
        variant: variants[fullId] ?? null,
      };
      visibleItems.push(item);
      visibleFlat.push(item);
    }

    if (visibleItems.length > 0) {
      visibleByProvider[pid] = {
        provider_name: pName,
        count: visibleItems.length,
        models: visibleItems,
      };
    }
  }

  // Include built-in OpenCode catalog models only when explicitly shown
  if (!Object.prototype.hasOwnProperty.call(providersCfg, "opencode") && !disabledSet.has("opencode")) {
    const builtinItems = [];
    for (const [key, vis] of visMap.entries()) {
      const sep = key.indexOf("::");
      const pid = key.slice(0, sep);
      const mid = key.slice(sep + 2);
      if (pid !== "opencode") continue;
      if (vis !== "show") {
        hiddenCount += 1;
        continue;
      }
      const fullId = `${pid}/${mid}`;
      if (provFilterL && !"opencode".includes(provFilterL)) continue;
      if (searchL && ![pid, mid, fullId].some((s) => s.toLowerCase().includes(searchL))) continue;

      const item = {
        full_id: fullId,
        providerID: pid,
        modelID: mid,
        name: mid,
        favorite: favSet.has(fullId),
        variant: variants[fullId] ?? null,
      };
      builtinItems.push(item);
      visibleFlat.push(item);
    }
    if (builtinItems.length > 0) {
      visibleByProvider.opencode = {
        provider_name: "OpenCode",
        count: builtinItems.length,
        models: builtinItems,
      };
    }
  }

  const out = {
    ok: true,
    default_model: rawCfg?.model || null,
    disabled_providers: disabledProviders,
    visible_count: visibleFlat.length,
    hidden_count: hiddenCount,
    wal_snapshot_used: walSnapshotUsed,
    favorites,
    recent,
    visible_by_provider: visibleByProvider,
  };
  if (warning) out.warning = warning;
  return out;
}
