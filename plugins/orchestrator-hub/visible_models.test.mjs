import "./test-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getVisibleModels } from "./visible_models.mjs";
import { createTraceStore, extractModelString, formatTraceBanner } from "./trace_store.mjs";
import { createTeamMemoryStore, formatPresetSummary, suggestTeamPreset } from "./team_memory.mjs";

function makeFixture({ userEntries, disabledProviders = ["hidden-host"], extraProviders = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-hub-test-"));
  const cfgPath = path.join(tmp, "opencode.json");
  const dbPath = path.join(tmp, "opencode.sqlite");

  const cfg = {
    model: "my-proxy/acme/main-model",
    disabled_providers: disabledProviders,
    provider: {
      "other-host": {
        name: "Other host",
        options: { baseURL: "http://127.0.0.1:8024/v1", apiKey: "SECRET_SHOULD_NEVER_LEAK" },
        models: {
          "claude-fable-5-2": { name: "Claude Fable 5.2" },
          "claude-opus-5-5": { name: "Claude Opus 5.5" },
        },
      },
      "my-proxy": {
        name: "My proxy",
        options: { baseURL: "http://127.0.0.1:8030/v1", apiKey: "EXAMPLE_VALUE_XYZ" },
        models: {
          "acme/main-model": { name: "Main Model" },
          "acme/second-model": { name: "GPT-6.2 Sol Thinking" },
          "acme/old-model": { name: "GPT-6.1 Sol Thinking" },
        },
      },
      "hidden-host": {
        name: "Disabled host",
        options: { baseURL: "http://127.0.0.1:9999/v1", apiKey: "EXAMPLE_VALUE" },
        models: { "old-model": { name: "Old Model" } },
      },
      ...extraProviders,
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE state (name TEXT, key TEXT, value TEXT, updated_at INTEGER);");
  const modelState = {
    favorite: [{ providerID: "my-proxy", modelID: "acme/second-model" }],
    recent: [{ providerID: "my-proxy", modelID: "acme/main-model" }],
    variant: { "my-proxy/acme/second-model": "high" },
    user: userEntries ?? [
      { providerID: "other-host", modelID: "claude-fable-5-2", visibility: "hide" },
      { providerID: "other-host", modelID: "claude-opus-5-5", visibility: "hide" },
      { providerID: "my-proxy", modelID: "acme/old-model", visibility: "hide" },
      { providerID: "opencode", modelID: "deepseek-v4.1-flash-free", visibility: "show" },
      { providerID: "opencode", modelID: "big-pickle", visibility: "hide" },
    ],
  };
  db.prepare("INSERT INTO state VALUES (?, ?, ?, ?)").run(
    "opencode.global.dat",
    "model",
    JSON.stringify(modelState),
    Date.now(),
  );
  db.close();

  return { tmp, cfgPath, dbPath, cfg };
}

test("filters hidden models, excludes disabled providers, replays WAL, and never leaks secrets", () => {
  const { tmp, cfgPath, dbPath, cfg } = makeFixture();
  try {
    const res1 = getVisibleModels({ configPath: cfgPath, sqlitePath: dbPath });
    assert.equal(res1.ok, true);
    assert.equal(res1.visible_by_provider["other-host"], undefined, "all other-host models were hidden");
    assert.equal(res1.visible_by_provider["hidden-host"], undefined, "disabled provider excluded");

    const lModels = res1.visible_by_provider["my-proxy"].models.map((m) => m.modelID);
    assert.deepEqual(lModels, ["acme/main-model", "acme/second-model"]);
    assert.deepEqual(res1.visible_by_provider.opencode.models.map((m) => m.modelID), [
      "deepseek-v4.1-flash-free",
    ]);

    // Test live WAL update + dynamically added/removed models
    const liveDb = new DatabaseSync(dbPath);
    liveDb.exec("PRAGMA journal_mode = WAL;");
    const updatedUser = [
      { providerID: "other-host", modelID: "claude-fable-5-2", visibility: "show" },
      { providerID: "other-host", modelID: "claude-opus-5-5", visibility: "hide" },
      { providerID: "my-proxy", modelID: "acme/old-model", visibility: "hide" },
    ];
    liveDb
      .prepare("UPDATE state SET value = ? WHERE name = 'opencode.global.dat' AND key = 'model'")
      .run(JSON.stringify({ favorite: [], recent: [], variant: {}, user: updatedUser }));

    cfg.provider.brandnew = {
      name: "Brand New Provider",
      options: { apiKey: "BRANDNEW_SECRET_TOKEN" },
      models: { "new-agent-v1": { name: "New Agent V1" } },
    };
    delete cfg.provider["my-proxy"].models["acme/second-model"];
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    const res2 = getVisibleModels({ configPath: cfgPath, sqlitePath: dbPath });
    liveDb.close();

    assert.deepEqual(res2.visible_by_provider["other-host"].models.map((m) => m.modelID), ["claude-fable-5-2"]);
    assert.deepEqual(res2.visible_by_provider.brandnew.models.map((m) => m.modelID), ["new-agent-v1"]);
    assert.deepEqual(res2.visible_by_provider["my-proxy"].models.map((m) => m.modelID), [
      "acme/main-model",
    ]);

    const serialized = JSON.stringify(res2);
    assert.equal(serialized.includes("SECRET"), false);
    assert.equal(serialized.includes("BRANDNEW_SECRET_TOKEN"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("trace_store tracks President -> Manager -> Worker hierarchy and formats red delegation banner", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-trace-test-"));
  try {
    const store = createTraceStore({
      filePath: path.join(tmp, "trace.json"),
      shared: {},
    });
    const mgr = store.upsert("ses_mgr_1", {
      parentID: "ses_root_1",
      rootID: "ses_root_1",
      parentAgent: "orchestrator",
      parentModel: "team-host/manager-model",
      agent: "council-manager",
      model: "team-host/fast-model",
      round: 1,
      maxRounds: 5,
      status: "running",
    });
    const wrk = store.upsert("ses_wrk_1", {
      parentID: "ses_mgr_1",
      rootID: "ses_root_1",
      parentAgent: "council-manager",
      parentModel: "team-host/fast-model",
      agent: "council-executor",
      model: "my-proxy/acme/main-model",
      round: 2,
      maxRounds: 5,
      attempt: 2,
      status: "running",
    });
    assert.match(formatTraceBanner(mgr), /🔴 \[مسار التفويض\] orchestrator .* ⬅ council-manager/);
    assert.match(formatTraceBanner(wrk), /my-proxy\/acme\/main-model.*جولة 2\/5.*محاولة 2\/3/);

    store.upsert("ses_wrk_1", { status: "finished" });
    const tree = store.formatTree({ rootID: "ses_root_1" });
    assert.match(tree, /الإجمالي: 2 \| شغّال: 1 \| متوقف\/فاشل: 0/);
    assert.match(tree, /✅ \[مسار التفويض\].*council-executor/);
    assert.equal(extractModelString({ id: "ses_abc123", agent: "council-manager" }), "");
    assert.equal(
      extractModelString({ model: { providerID: "team-host", modelID: "fast-model" } }),
      "team-host/fast-model",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("team_memory saves/recalls per-project & global presets and suggests dynamic visible models", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-mem-test-"));
  try {
    const store = createTeamMemoryStore({ filePath: path.join(tmp, "orchestrator_memory.json") });
    assert.equal(store.get({ projectDir: "D:\\proj\\a" }).source, "none");

    const saved = store.save({
      projectDir: "D:\\proj\\a",
      preset: {
        mode: "parallel_consult",
        president_model: "team-host/fast-model",
        manager_enabled: true,
        manager_model: "team-host/manager-model",
        workers: [{ agent: "council-researcher", model: "my-proxy/acme/second-model", count: 2 }],
        rounds_per_task: 8,
        notes: "تبديل مرن بين الموديلات",
      },
    });
    assert.equal(saved.source, "project");
    assert.equal(saved.preset.rounds_per_task, 8);
    assert.equal(saved.preset.workers[0].count, 2);

    const recalledProj = store.get({ projectDir: "d:/proj/a/" });
    assert.equal(recalledProj.source, "project");
    assert.equal(recalledProj.preset.president_model, "team-host/fast-model");

    const recalledOther = store.get({ projectDir: "D:\\proj\\b" });
    assert.equal(recalledOther.source, "global");
    assert.match(formatPresetSummary(recalledOther.preset), /parallel_consult.*حد الجولات: 8\/مهمة/);

    const vis = {
      visible_by_provider: {
        custom: { models: [{ full_id: "custom/my-agent-v2", modelID: "my-agent-v2" }] },
      },
    };
    const sugg = suggestTeamPreset({ taskSize: "large", visibleRes: vis });
    assert.equal(sugg.president_model, "custom/my-agent-v2");
    assert.equal(sugg.mode, "full_autonomous");
    assert.ok(sugg.workers.length >= 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
