// Atomic lease lock & fencing token guard for orchestrator-hub
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HUB } from "./hub_config.mjs";

export const DEFAULT_LEASE_FILE = path.join(os.homedir(), ".config", "opencode", "active_leases.json");
export const DEFAULT_LEASE_TTL_MS = 300_000; // 300s
export const STALE_LOCK_MS = 30_000;

function normalizeTargetPath(target) {
  const raw = String(target || "").trim();
  if (!raw) return "";
  return path.resolve(raw).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function inspectShellTarget(command) {
  const cmd = String(command || "");
  if (!cmd.trim()) {
    return { touchesProtected: false, mutates: false, targets: [], reason: "empty" };
  }
  const targets = new Set();
  const configOpencodeRe = /(?:[A-Za-z]:[\\/][^\s"'`|;&<>]+|~|\$HOME|\$env:USERPROFILE|%USERPROFILE%)?[\\/]?\.config[\\/]opencode(?:[\\/][^\s"'`|;&<>]*)?/gi;
  const plain = cmd.replaceAll("\\", "/").toLowerCase();
  for (const dir of HUB.protectedFolders) if (plain.includes(dir.replaceAll("\\", "/").toLowerCase())) targets.add(dir);
  for (const m of cmd.matchAll(configOpencodeRe)) targets.add(m[0]);

  const touchesProtected = targets.size > 0;
  const writeVerbRe = /\b(Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Remove-Item|New-Item|Rename-Item|Clear-Content|rm|mv|cp|del|erase|rmdir|mkdir|ni|ri|sc|ac|tee|git\s+(?:commit|checkout|reset|clean|apply|merge|rebase|stash)|node\s+-e|python\s+-c)\b|(?:^|[^<>])>>?(?![>&])/i;
  const mutates = touchesProtected && writeVerbRe.test(cmd);
  return {
    touchesProtected,
    mutates,
    targets: [...targets],
    reason: mutates
      ? "shell_mutates_protected_target"
      : touchesProtected
        ? "shell_reads_protected_target"
        : "clean",
  };
}

export function createLeaseGuard({
  leaseFilePath = DEFAULT_LEASE_FILE,
  lockFilePath = `${leaseFilePath}.lock`,
  defaultTtlMs = DEFAULT_LEASE_TTL_MS,
  nowFn = () => Date.now(),
  forceLockError = false,
} = {}) {
  function withAtomicLock(fn) {
    if (forceLockError) {
      const err = new Error("Simulated lock acquisition failure (fail-closed)");
      err.code = "ELOCKFAIL";
      throw err;
    }
    fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
    let fd = null;
    const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const deadline = nowFn() + 2500;
    while (fd === null) {
      try {
        fd = fs.openSync(lockFilePath, "wx");
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: nowFn(), token: lockToken }), "utf8");
      } catch (err) {
        if (err && err.code === "EEXIST") {
          try {
            const st = fs.statSync(lockFilePath);
            if (nowFn() - st.mtimeMs > STALE_LOCK_MS) {
              fs.unlinkSync(lockFilePath);
              continue;
            }
          } catch {
            // lock may have just been released
          }
          if (nowFn() >= deadline) {
            const lockErr = new Error(`Lease lock busy at ${lockFilePath} (fail-closed)`);
            lockErr.code = "ELOCKBUSY";
            throw lockErr;
          }
          const waitUntil = Date.now() + 25;
          while (Date.now() < waitUntil) {
            // brief synchronous spin inside local lock contention window
          }
          continue;
        }
        throw err;
      }
    }

    try {
      return fn();
    } finally {
      try {
        if (fd !== null) fs.closeSync(fd);
      } catch {
        // ignore close error
      }
      try {
        if (fs.existsSync(lockFilePath)) {
          const cur = JSON.parse(fs.readFileSync(lockFilePath, "utf8"));
          if (cur && cur.token === lockToken) {
            fs.unlinkSync(lockFilePath);
          }
        }
      } catch {
        // do NOT blindly unlink another owner's lock on parse/race error
      }
    }
  }

  function readStateUnlocked() {
    if (!fs.existsSync(leaseFilePath)) {
      return { version: "1.0", last_fencing_token: 0, leases: {} };
    }
    const raw = fs.readFileSync(leaseFilePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.leases || typeof parsed.leases !== "object" || Array.isArray(parsed.leases)) {
      throw new Error("Corrupted active_leases.json state (fail-closed)");
    }
    if (
      parsed.last_fencing_token !== undefined &&
      (!Number.isInteger(parsed.last_fencing_token) || parsed.last_fencing_token < 0)
    ) {
      throw new Error("Corrupted last_fencing_token in active_leases.json (fail-closed)");
    }
    return {
      version: "1.0",
      last_fencing_token: parsed.last_fencing_token ?? 0,
      leases: { ...parsed.leases },
    };
  }

  function writeStateUnlocked(state) {
    const tmp = `${leaseFilePath}.tmp-${process.pid}-${nowFn()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, leaseFilePath);
  }

  function pruneExpired(state, now) {
    let changed = false;
    for (const [k, lease] of Object.entries(state.leases)) {
      if (!lease || Number(lease.expires_at || 0) <= now) {
        delete state.leases[k];
        changed = true;
      }
    }
    return changed;
  }

  function acquireLease({ target, owner, ttlMs = defaultTtlMs, metadata = {} } = {}) {
    const key = normalizeTargetPath(target);
    const cleanOwner = String(owner || "").trim();
    if (!key || !cleanOwner) {
      return { ok: false, failClosed: true, error: "target and owner are required" };
    }
    const effTtl = Math.max(1000, Number(ttlMs) || defaultTtlMs);
    try {
      return withAtomicLock(() => {
        const now = nowFn();
        const state = readStateUnlocked();
        pruneExpired(state, now);
        const existing = state.leases[key];
        if (existing && existing.owner !== cleanOwner && existing.expires_at > now) {
          return {
            ok: false,
            conflict: true,
            error: `Target '${key}' is actively leased by '${existing.owner}' until ${new Date(existing.expires_at).toISOString()}`,
            active_lease: existing,
          };
        }
        const nextToken = state.last_fencing_token + 1;
        state.last_fencing_token = nextToken;
        const lease = {
          target: key,
          owner: cleanOwner,
          fencing_token: nextToken,
          acquired_at: existing && existing.owner === cleanOwner ? existing.acquired_at : now,
          heartbeat_at: now,
          expires_at: now + effTtl,
          ttl_ms: effTtl,
          pid: process.pid,
          metadata: metadata && typeof metadata === "object" ? metadata : {},
        };
        state.leases[key] = lease;
        writeStateUnlocked(state);
        return { ok: true, lease, fencing_token: nextToken };
      });
    } catch (err) {
      return { ok: false, failClosed: true, error: String(err?.message || err) };
    }
  }

  function heartbeatLease({ target, owner, fencingToken, ttlMs = defaultTtlMs } = {}) {
    const key = normalizeTargetPath(target);
    const cleanOwner = String(owner || "").trim();
    const effTtl = Math.max(1000, Number(ttlMs) || defaultTtlMs);
    try {
      return withAtomicLock(() => {
        const now = nowFn();
        const state = readStateUnlocked();
        pruneExpired(state, now);
        const existing = state.leases[key];
        if (!existing) {
          return { ok: false, error: "no_active_lease" };
        }
        if (existing.owner !== cleanOwner) {
          return { ok: false, conflict: true, error: `lease_owned_by:${existing.owner}`, active_lease: existing };
        }
        if (fencingToken !== undefined && Number(fencingToken) !== existing.fencing_token) {
          return {
            ok: false,
            staleToken: true,
            error: `fencing_token_mismatch: expected ${existing.fencing_token}, got ${fencingToken}`,
          };
        }
        existing.heartbeat_at = now;
        existing.expires_at = now + effTtl;
        existing.ttl_ms = effTtl;
        writeStateUnlocked(state);
        return { ok: true, lease: existing, fencing_token: existing.fencing_token };
      });
    } catch (err) {
      return { ok: false, failClosed: true, error: String(err?.message || err) };
    }
  }

  function releaseLease({ target, owner, fencingToken } = {}) {
    const key = normalizeTargetPath(target);
    const cleanOwner = String(owner || "").trim();
    if (!key) return { ok: false, failClosed: true, error: "target is required" };
    try {
      return withAtomicLock(() => {
        const now = nowFn();
        const state = readStateUnlocked();
        pruneExpired(state, now);
        const existing = state.leases[key];
        if (!existing) {
          writeStateUnlocked(state);
          return { ok: true, released: false, reason: "already_expired_or_absent" };
        }
        if (cleanOwner && existing.owner !== cleanOwner) {
          return { ok: false, conflict: true, error: `cannot_release_lease_owned_by:${existing.owner}`, active_lease: existing };
        }
        if (fencingToken !== undefined && Number(fencingToken) !== existing.fencing_token) {
          return {
            ok: false,
            staleToken: true,
            error: `fencing_token_mismatch: expected ${existing.fencing_token}, got ${fencingToken}`,
          };
        }
        delete state.leases[key];
        writeStateUnlocked(state);
        return { ok: true, released: true, released_lease: existing };
      });
    } catch (err) {
      return { ok: false, failClosed: true, error: String(err?.message || err) };
    }
  }

  function verifyFencingToken({ target, fencingToken, owner } = {}) {
    const key = normalizeTargetPath(target);
    const tok = Number(fencingToken);
    if (!key || !Number.isInteger(tok) || tok <= 0) {
      return { ok: false, valid: false, failClosed: true, error: "valid target and positive integer fencingToken are required" };
    }
    try {
      return withAtomicLock(() => {
        const now = nowFn();
        const state = readStateUnlocked();
        const pruned = pruneExpired(state, now);
        if (pruned) writeStateUnlocked(state);
        const existing = state.leases[key];
        if (!existing) {
          return { ok: false, valid: false, error: "lease_missing_or_expired", last_fencing_token: state.last_fencing_token };
        }
        if (owner && existing.owner !== String(owner).trim()) {
          return { ok: false, valid: false, error: `owner_mismatch:${existing.owner}`, active_lease: existing };
        }
        if (existing.fencing_token !== tok) {
          return {
            ok: false,
            valid: false,
            staleToken: true,
            error: `stale_fencing_token: current=${existing.fencing_token}, provided=${tok}`,
            active_lease: existing,
          };
        }
        return { ok: true, valid: true, lease: existing, fencing_token: existing.fencing_token };
      });
    } catch (err) {
      return { ok: false, valid: false, failClosed: true, error: String(err?.message || err) };
    }
  }

  function checkLeases({ target } = {}) {
    try {
      return withAtomicLock(() => {
        const now = nowFn();
        const state = readStateUnlocked();
        if (pruneExpired(state, now)) writeStateUnlocked(state);
        if (target) {
          const key = normalizeTargetPath(target);
          const hit = state.leases[key] || null;
          return { ok: true, target: key, active: Boolean(hit), lease: hit, last_fencing_token: state.last_fencing_token };
        }
        return {
          ok: true,
          count: Object.keys(state.leases).length,
          last_fencing_token: state.last_fencing_token,
          leases: Object.values(state.leases),
        };
      });
    } catch (err) {
      return { ok: false, failClosed: true, error: String(err?.message || err) };
    }
  }

  return {
    acquireLease,
    heartbeatLease,
    releaseLease,
    verifyFencingToken,
    checkLeases,
    inspectShellTarget,
    normalizeTargetPath,
  };
}

const defaultGuard = createLeaseGuard();
export const acquireLease = defaultGuard.acquireLease;
export const heartbeatLease = defaultGuard.heartbeatLease;
export const releaseLease = defaultGuard.releaseLease;
export const verifyFencingToken = defaultGuard.verifyFencingToken;
export const checkLeases = defaultGuard.checkLeases;
