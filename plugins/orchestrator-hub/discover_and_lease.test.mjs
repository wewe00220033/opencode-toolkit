import "./test-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import {
  DEFAULT_LEASE_FILE,
  createLeaseGuard,
  inspectShellTarget,
} from "./lease_guard.mjs";
import { execFileSync } from "node:child_process";
import {
  cleanupWorktree,
  createWorktree,
  inspectWorktree,
  isGitRepo,
  listWorktrees,
} from "./worktree_guard.mjs";
import { createTraceStore } from "./trace_store.mjs";

// discover_registry.mjs reads its cache path when it loads, so set it first: the live capabilities-cache.json is never touched.
const CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "orch-cap-cache-"));
process.env.ORCHESTRATOR_CAP_CACHE_PATH = path.join(CACHE_DIR, "capabilities-cache.json");
after(() => fs.rmSync(CACHE_DIR, { recursive: true, force: true }));
const {
  MODEL_CAPS,
  createDiscoveryMemoryStore,
  getCachedCapabilities,
  probeLiveLocalPorts,
  scanInstalledCapabilities,
} = await import("./discover_registry.mjs");
const {
  default: pluginDefault,
  PLUGIN_BUILD_ID,
  buildHonestAntiRefusalHeader,
  waitForChildSettlement,
} = await import("./index.js");

test("discover_registry supports OR-search, includes port :8026, and cleanly separates vision vs image_gen", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-discover-test-"));
  try {
    // Extra temporary skills fixture for multi-word OR search
    const skillAlpha = path.join(tmp, "skills", "alpha-vision-helper");
    const skillBeta = path.join(tmp, "skills", "beta-audio-tool");
    fs.mkdirSync(skillAlpha, { recursive: true });
    fs.mkdirSync(skillBeta, { recursive: true });
    fs.writeFileSync(
      path.join(skillAlpha, "SKILL.md"),
      "---\nname: alpha-vision-helper\ndescription: Inspects UI screenshots cleanly\n---\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(skillBeta, "SKILL.md"),
      "---\nname: beta-audio-tool\ndescription: Transcribes audio streams\n---\n",
      "utf8",
    );

    const scanned = scanInstalledCapabilities({
      query: "nonexistent_xyz_token alpha-vision-helper",
      extraSkillsDir: path.join(tmp, "skills"),
    });
    assert.equal(
      scanned.skills.some((s) => s.name === "alpha-vision-helper"),
      true,
      "OR-search should match if ANY query token matches",
    );
    assert.equal(
      scanned.skills.some((s) => s.name === "beta-audio-tool"),
      false,
      "Unmatched skill should be excluded",
    );

    // Memory store OR-search
    const memPath = path.join(tmp, "discovered_capabilities.json");
    const mem = createDiscoveryMemoryStore(memPath);
    mem.remember({
      key: "vision_8026",
      capability: "Local vision bridge",
      how_to_use: "http://127.0.0.1:8026/v1",
      verified: true,
    });
    const recalled = mem.recall("missing_keyword, 8026");
    assert.equal(recalled.length, 1);
    assert.equal(recalled[0].key, "vision_8026");

    // Vision vs image_gen split verification
    assert.deepEqual(
      { vision: MODEL_CAPS["vision-host/vision-model"].vision, image_gen: MODEL_CAPS["vision-host/vision-model"].image_gen },
      { vision: true, image_gen: false },
    );
    assert.deepEqual(
      { vision: MODEL_CAPS["image-host/image-model"].vision, image_gen: MODEL_CAPS["image-host/image-model"].image_gen },
      { vision: true, image_gen: true },
    );
    assert.deepEqual(
      { vision: MODEL_CAPS["team-host/manager-model"].vision, image_gen: MODEL_CAPS["team-host/manager-model"].image_gen },
      { vision: true, image_gen: false },
    );
    assert.deepEqual(
      {
        vision: MODEL_CAPS["my-proxy/acme/main-model"].vision,
        image_gen: MODEL_CAPS["my-proxy/acme/main-model"].image_gen,
      },
      { vision: false, image_gen: false },
    );

    // Mock HTTP bridge to verify getCachedCapabilities model annotation + DEFAULT_PROBE_PORTS includes 8026
    const srv = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") {
        res.end(JSON.stringify({ service: "mock-host" }));
      } else if (req.url === "/v1/models") {
        res.end(
          JSON.stringify({
            data: [{ id: "vision-model" }, { id: "image-model" }, { id: "text-model" }],
          }),
        );
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      const sharedCache = { health: {}, models: {} };
      const cap = await getCachedCapabilities(port, { shared: sharedCache });
      assert.equal(cap.alive, true);
      const byId = Object.fromEntries(cap.models.map((m) => [m.id, m]));
      assert.equal(byId["vision-model"].vision, true);
      assert.equal(byId["vision-model"].image_gen, false);
      assert.equal(byId["image-model"].vision, true);
      assert.equal(byId["image-model"].image_gen, true);
      assert.equal(byId["text-model"].vision, false);
      assert.equal(byId["text-model"].image_gen, false);
    } finally {
      await new Promise((r) => srv.close(r));
    }

    // Confirm :8026 is in default probed ports without touching banned ports (8025/8037)
    // The isolated cache is empty, so this would call every live bridge . Keep it offline.
    const realFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (url) => { urls.push(String(url)); throw new Error("offline test"); };
    let probed;
    try {
      probed = await probeLiveLocalPorts([]);
    } finally {
      globalThis.fetch = realFetch;
    }
    const portNums = probed.map((p) => p.port);
    assert.ok(urls.includes("http://127.0.0.1:8030/health/liveliness"), "8030 must use the free liveness route");
    const savedCache = JSON.parse(fs.readFileSync(process.env.ORCHESTRATOR_CAP_CACHE_PATH, "utf8"));
    assert.ok(savedCache.health["8026"], "the cache is written to ORCHESTRATOR_CAP_CACHE_PATH");
    assert.equal(portNums.includes(8026), true, "Port 8026 must be probed by default");
    assert.equal(portNums.includes(8025), false, "Banned port 8025 must never be probed");
    assert.equal(portNums.includes(8037), false, "Banned port 8037 must never be probed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("lease_guard enforces wx atomic .lock cleanup, monotonic fencing_token, TTL/heartbeat, fail-closed, and inspectShellTarget", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-lease-test-"));
  const realExistedBefore = fs.existsSync(DEFAULT_LEASE_FILE);
  const realContentBefore = realExistedBefore ? fs.readFileSync(DEFAULT_LEASE_FILE, "utf8") : null;

  try {
    const leaseFile = path.join(tmp, "active_leases.json");
    const lockFile = `${leaseFile}.lock`;
    let fakeNow = 1_700_000_000_000;
    const guard = createLeaseGuard({
      leaseFilePath: leaseFile,
      lockFilePath: lockFile,
      nowFn: () => fakeNow,
    });

    const targetDir = path.join(tmp, "workspace-a");
    const acq1 = guard.acquireLease({ target: targetDir, owner: "ses_owner_1" });
    assert.equal(acq1.ok, true);
    assert.equal(acq1.fencing_token, 1);
    assert.equal(acq1.lease.ttl_ms, 300_000);
    assert.equal(fs.existsSync(lockFile), false, ".lock file must be cleaned up in finally");

    // Conflict from another owner while lease is active
    const conflict = guard.acquireLease({ target: targetDir, owner: "ses_owner_2" });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict, true);

    // Verify valid token vs stale token
    assert.equal(guard.verifyFencingToken({ target: targetDir, fencingToken: 1, owner: "ses_owner_1" }).valid, true);
    assert.equal(guard.verifyFencingToken({ target: targetDir, fencingToken: 999 }).valid, false);

    // Heartbeat extends expiry
    fakeNow += 200_000;
    const hb = guard.heartbeatLease({ target: targetDir, owner: "ses_owner_1", fencingToken: 1 });
    assert.equal(hb.ok, true);
    assert.equal(hb.lease.expires_at, fakeNow + 300_000);

    // Release and re-acquire increments fencing_token monotonically
    const rel = guard.releaseLease({ target: targetDir, owner: "ses_owner_1", fencingToken: 1 });
    assert.equal(rel.ok, true);
    assert.equal(rel.released, true);

    const acq2 = guard.acquireLease({ target: targetDir, owner: "ses_owner_2" });
    assert.equal(acq2.ok, true);
    assert.equal(acq2.fencing_token, 2, "fencing_token must strictly increase across leases");
    assert.equal(guard.verifyFencingToken({ target: targetDir, fencingToken: 1 }).valid, false, "old fencing token rejected");

    // TTL expiration allows takeover with monotonic token=3
    fakeNow += 301_000;
    const acq3 = guard.acquireLease({ target: targetDir, owner: "ses_owner_3" });
    assert.equal(acq3.ok, true);
    assert.equal(acq3.fencing_token, 3);

    // Fail-closed when lock fails or active_leases.json is corrupted
    const brokenGuard = createLeaseGuard({
      leaseFilePath: leaseFile,
      lockFilePath: lockFile,
      forceLockError: true,
    });
    const failClosedRes = brokenGuard.acquireLease({ target: targetDir, owner: "ses_owner_3" });
    assert.equal(failClosedRes.ok, false);
    assert.equal(failClosedRes.failClosed, true);

    fs.writeFileSync(leaseFile, "{corrupted-json", "utf8");
    const corruptCheck = guard.checkLeases({ target: targetDir });
    assert.equal(corruptCheck.ok, false);
    assert.equal(corruptCheck.failClosed, true);
    assert.equal(fs.existsSync(lockFile), false, ".lock cleaned up even when JSON parse throws");

    // inspectShellTarget checks
    const s1 = inspectShellTarget("Remove-Item -Recurse D:\\work\\sandbox\\temp");
    assert.equal(s1.touchesProtected, true);
    assert.equal(s1.mutates, true);

    const s2 = inspectShellTarget("Set-Content -Path C:\\Users\\me\\.config\\opencode\\opencode.json -Value '{}'");
    assert.equal(s2.touchesProtected, true);
    assert.equal(s2.mutates, true);

    const s3 = inspectShellTarget("Get-Content C:\\Users\\me\\.config\\opencode\\AGENTS.md");
    assert.equal(s3.touchesProtected, true);
    assert.equal(s3.mutates, false);

    const s4 = inspectShellTarget("node --test plugins/my-local-test.mjs");
    assert.equal(s4.touchesProtected, false);
    assert.equal(s4.mutates, false);

    // Ensure real active_leases.json was untouched
    assert.equal(fs.existsSync(DEFAULT_LEASE_FILE), realExistedBefore);
    if (realExistedBefore) {
      assert.equal(fs.readFileSync(DEFAULT_LEASE_FILE, "utf8"), realContentBefore);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PLUGIN_BUILD_ID is v2.7-2026-12-22 and waitForChildSettlement distinguishes finished vs timed_out vs failed", async () => {
  assert.equal(PLUGIN_BUILD_ID, "v2.7-2026-12-22");
  assert.equal(pluginDefault.id, "orchestrator-hub");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-settle-test-"));
  try {
    const traceStore = createTraceStore({ filePath: path.join(tmp, "trace.json"), shared: {} });

    // 1. Delayed settlement -> finished with real assistant summary
    let polls = 0;
    const mockCtxFinish = {
      subagent: {
        list: async () => {
          polls += 1;
          return [{ id: "ses_child_ok", status: polls < 2 ? "running" : "succeeded" }];
        },
      },
      session: {
        get: async () => ({ id: "ses_child_ok", status: polls < 2 ? "busy" : "idle" }),
        context: async () =>
          polls < 2
            ? [{ role: "user", content: "do work" }]
            : [
                { role: "user", content: "do work" },
                { role: "assistant", status: "completed", text: "All tasks verified 100%." },
              ],
      },
    };
    const resOk = await waitForChildSettlement(mockCtxFinish, "ses_child_ok", traceStore, 5000, {
      pollIntervalMs: 60,
    });
    assert.equal(resOk.status, "finished");
    assert.equal(resOk.child_summary, "All tasks verified 100%.");
    assert.equal(traceStore.get("ses_child_ok").status, "finished");

    // 2. Never finishes -> timed_out
    const mockCtxTimeout = {
      subagent: { list: async () => [{ id: "ses_child_slow", status: "running" }] },
      session: {
        get: async () => ({ id: "ses_child_slow", status: "busy" }),
        context: async () => [{ role: "user", content: "long job" }],
      },
    };
    const resTimeout = await waitForChildSettlement(mockCtxTimeout, "ses_child_slow", traceStore, 1100, {
      pollIntervalMs: 100,
    });
    assert.equal(resTimeout.status, "timed_out");
    assert.equal(traceStore.get("ses_child_slow").status, "timed_out");

    // 3. Crashes -> failed
    const mockCtxFail = {
      subagent: { list: async () => [{ id: "ses_child_err", status: "failed", error: "provider_502" }] },
      session: {
        get: async () => ({ id: "ses_child_err", status: "failed" }),
        context: async () => [{ role: "user", content: "boom" }],
      },
    };
    const resFail = await waitForChildSettlement(mockCtxFail, "ses_child_err", traceStore, 3000, {
      pollIntervalMs: 60,
    });
    assert.equal(resFail.status, "failed");
    assert.match(resFail.error, /provider_502/);
    assert.equal(traceStore.get("ses_child_err").status, "failed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("waitForChildSettlement does not settle early on tool-call assistant turns (finish=tool-calls / parts=[tool])", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-settle-toolcalls-"));
  try {
    const traceStore = createTraceStore({ filePath: path.join(tmp, "trace.json"), shared: {} });

    // Child keeps polling while assistant turns are tool-call turns, settles only on finish=stop
    let polls = 0;
    const mockCtxToolCalls = {
      subagent: { list: async () => [] },
      session: {
        get: async () => ({ id: "ses_child_toolcalls" }),
        context: async () => {
          polls += 1;
          if (polls === 1) {
            return [
              { role: "user", content: "do work" },
              { role: "assistant", finish: "tool-calls", text: "starting..." },
            ];
          }
          if (polls === 2) {
            return [
              { role: "user", content: "do work" },
              { role: "assistant", parts: [{ type: "tool" }], text: "working..." },
            ];
          }
          return [
            { role: "user", content: "do work" },
            { role: "assistant", finish: "stop", text: "done" },
          ];
        },
      },
    };
    const resTool = await waitForChildSettlement(mockCtxToolCalls, "ses_child_toolcalls", traceStore, 5000, {
      pollIntervalMs: 60,
    });
    assert.equal(resTool.status, "finished");
    assert.equal(resTool.child_summary, "done");
    assert.ok(polls >= 3, `expected polling to continue past tool-call turns, got ${polls} poll(s)`);
    assert.equal(traceStore.get("ses_child_toolcalls").status, "finished");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("role policy headers enforce primary model + fallback delegation-only no-direct-edit", () => {
  const fallbackHdr = buildHonestAntiRefusalHeader("orchestrator", "team-host", "manager-model");
  assert.match(fallbackHdr, /DELEGATION-ONLY/i);
  assert.match(fallbackHdr, /MUST NOT call edit\/write\/apply_patch/i);
  assert.match(fallbackHdr, /asking the owner first/i);

  const primaryHdr = buildHonestAntiRefusalHeader("orchestrator", "my-proxy", "acme/main-model");
  assert.match(primaryHdr, /PRIMARY ORCHESTRATOR/i);
  assert.match(primaryHdr, /ask the owner before falling back/i);
  assert.equal(PLUGIN_BUILD_ID, "v2.7-2026-12-22");
});

test("worktree_guard isolates parallel git writes cleanly and degrades gracefully on non-git dirs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-wt-test-"));
  const wtRoot = path.join(tmp, "worktrees");
  const nonGitDir = path.join(tmp, "plain-folder");
  const repoDir = path.join(tmp, "repo");
  try {
    fs.mkdirSync(nonGitDir, { recursive: true });
    assert.equal(isGitRepo(nonGitDir), null);
    const nonGitRes = createWorktree({ repoDir: nonGitDir, taskId: "t0", worktreesRoot: wtRoot });
    assert.equal(nonGitRes.ok, true);
    assert.equal(nonGitRes.mode, "lease_only");
    assert.equal(nonGitRes.is_git_repo, false);

    // Initialize isolated temp git repo
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "app.txt"), "v1\n", "utf8");
    execFileSync("git", ["add", "app.txt"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    assert.ok(isGitRepo(repoDir));
    const created = createWorktree({ repoDir, taskId: "writer-alpha", worktreesRoot: wtRoot });
    assert.equal(created.ok, true);
    assert.equal(created.mode, "git_worktree");
    assert.ok(created.worktree_path && fs.existsSync(created.worktree_path));
    assert.equal(created.branch, "orch-wt/writer-alpha");

    // Edit inside isolated worktree; main repo must remain untouched
    fs.writeFileSync(path.join(created.worktree_path, "app.txt"), "v2-isolated\n", "utf8");
    assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v1\n");

    const listed = listWorktrees({ repoDir });
    assert.equal(listed.worktrees.length, 2);
    const insp = inspectWorktree({ worktreePath: created.worktree_path });
    assert.equal(insp.ok, true);
    assert.equal(insp.dirty, true);

    const cleaned = cleanupWorktree({
      repoDir,
      worktreePath: created.worktree_path,
      branch: created.branch,
      force: true,
      deleteBranch: true,
    });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.removed, true);
    assert.equal(cleaned.branch_deleted, true);
    assert.equal(fs.existsSync(created.worktree_path), false);
    assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "v1\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MAIN P1-1: waitForChildSettlement enforces hard deadline & separates caller_aborted from child_failed", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orch-settle-p1-"));
  try {
    const traceStore = createTraceStore({ filePath: path.join(tmp, "trace.json"), shared: {} });
    // 1. Hanging awaited call inside poll loop must still settle near timeoutMs (not hang forever)
    const neverCtx = {
      subagent: { list: () => new Promise(() => {}) },
      session: { get: () => new Promise(() => {}), context: () => new Promise(() => {}) },
    };
    const t0 = Date.now();
    const resHang = await waitForChildSettlement(neverCtx, "ses_hang", traceStore, 1000, { pollIntervalMs: 50 });
    const dt = Date.now() - t0;
    assert.equal(resHang.status, "timed_out");
    assert.ok(dt < 3500, `hard deadline overshot: ${dt}ms`);

    // 2. Caller abort returns status='caller_aborted' and marks trace 'aborted_wait' (NOT 'failed')
    const ac = new AbortController();
    ac.abort();
    const resAbort = await waitForChildSettlement(neverCtx, "ses_aborted_wait", traceStore, 2000, { signal: ac.signal });
    assert.equal(resAbort.status, "caller_aborted");
    assert.equal(traceStore.get("ses_aborted_wait").status, "aborted_wait");

    // 3. OpenCode 2.6.6 appends { type: 'idle', outcome: 'succeeded' } after assistant turn
    const idleCtx = {
      subagent: { list: async () => [] },
      session: {
        get: async () => ({ id: "ses_idle_266" }),
        context: async () => [
          { role: "user", content: "do task" },
          { type: "assistant", finish: "stop", text: "Done cleanly!" },
          { type: "idle", outcome: "succeeded" },
        ],
      },
    };
    const resIdle = await waitForChildSettlement(idleCtx, "ses_idle_266", traceStore, 3000, { pollIntervalMs: 50 });
    assert.equal(resIdle.status, "finished");
    assert.equal(resIdle.child_summary, "Done cleanly!");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
