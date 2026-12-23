// Lightweight git worktree isolation helper for parallel writer subagents (2-A).
// Automatically degrades to lease_guard.mjs when the target directory is NOT a git repository.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROTECTED_BRANCHES = new Set(["main", "master", "HEAD"]);

function sanitizeSegment(raw, fallback = "task") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 20_000,
  }).trim();
}

export function isGitRepo(dir) {
  const target = String(dir || "").trim();
  if (!target || !fs.existsSync(target)) return null;
  try {
    const top = runGit(["rev-parse", "--show-toplevel"], target);
    return top ? path.resolve(top) : null;
  } catch {
    return null;
  }
}

export function listWorktrees({ repoDir }) {
  const root = isGitRepo(repoDir);
  if (!root) {
    return { ok: true, mode: "lease_only", is_git_repo: false, repo_root: null, worktrees: [] };
  }
  const raw = runGit(["worktree", "list", "--porcelain"], root);
  const worktrees = [];
  let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur) {
        worktrees.push(cur);
        cur = null;
      }
      continue;
    }
    const sp = line.indexOf(" ");
    const key = sp >= 0 ? line.slice(0, sp) : line;
    const val = sp >= 0 ? line.slice(sp + 1).trim() : "";
    if (key === "worktree") {
      cur = { path: val, head: "", branch: "", detached: false };
    } else if (cur && key === "HEAD") {
      cur.head = val;
    } else if (cur && key === "branch") {
      cur.branch = val.replace(/^refs\/heads\//, "");
    } else if (cur && key === "detached") {
      cur.detached = true;
    }
  }
  if (cur) worktrees.push(cur);
  return { ok: true, mode: "git_worktree", is_git_repo: true, repo_root: root, worktrees };
}

export function createWorktree({
  repoDir,
  taskId = "",
  baseRef = "HEAD",
  worktreesRoot = "",
} = {}) {
  const root = isGitRepo(repoDir);
  if (!root) {
    return {
      ok: true,
      mode: "lease_only",
      is_git_repo: false,
      repo_root: null,
      worktree_path: null,
      branch: null,
      reason: "not_a_git_repo_degraded_to_lease_guard",
    };
  }
  const safeId = sanitizeSegment(taskId, `wt-${Date.now().toString(36)}`);
  const repoName = sanitizeSegment(path.basename(root), "repo");
  const baseDir = worktreesRoot
    ? path.resolve(worktreesRoot)
    : path.join(os.tmpdir(), "opencode-worktrees", repoName);
  fs.mkdirSync(baseDir, { recursive: true });
  const wtPath = path.join(baseDir, safeId);
  const branch = `orch-wt/${safeId}`;
  if (fs.existsSync(wtPath)) {
    return {
      ok: false,
      mode: "git_worktree",
      is_git_repo: true,
      repo_root: root,
      worktree_path: wtPath,
      branch,
      error: `worktree_path_already_exists:${wtPath}`,
    };
  }
  try {
    runGit(["worktree", "add", "-b", branch, wtPath, String(baseRef || "HEAD")], root);
    return {
      ok: true,
      mode: "git_worktree",
      is_git_repo: true,
      repo_root: root,
      worktree_path: wtPath,
      branch,
      base_ref: String(baseRef || "HEAD"),
    };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err).trim();
    return {
      ok: false,
      mode: "git_worktree",
      is_git_repo: true,
      repo_root: root,
      worktree_path: null,
      branch,
      error: `worktree_add_failed:${msg.slice(0, 400)}`,
    };
  }
}

export function inspectWorktree({ worktreePath }) {
  const target = String(worktreePath || "").trim();
  if (!target || !fs.existsSync(target)) {
    return { ok: false, error: `worktree_not_found:${target}` };
  }
  try {
    const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], target);
    const status = runGit(["status", "--short"], target);
    const diffStat = runGit(["diff", "--stat"], target);
    return {
      ok: true,
      worktree_path: path.resolve(target),
      branch,
      dirty: Boolean(status),
      status_short: status,
      diff_stat: diffStat,
    };
  } catch (err) {
    return { ok: false, error: `worktree_inspect_failed:${String(err?.stderr || err?.message || err).slice(0, 300)}` };
  }
}

export function cleanupWorktree({
  repoDir,
  worktreePath,
  branch = "",
  force = false,
  deleteBranch = false,
} = {}) {
  const root = isGitRepo(repoDir);
  if (!root) {
    return { ok: true, mode: "lease_only", is_git_repo: false, removed: false, reason: "not_a_git_repo" };
  }
  const target = path.resolve(String(worktreePath || ""));
  if (!worktreePath || target.toLowerCase() === root.toLowerCase()) {
    return { ok: false, error: "refusing_to_remove_primary_repo_root" };
  }
  const errors = [];
  let removed = false;
  if (fs.existsSync(target)) {
    try {
      const rmArgs = ["worktree", "remove", ...(force ? ["--force"] : []), target];
      runGit(rmArgs, root);
      removed = true;
    } catch (err) {
      errors.push(`remove:${String(err?.stderr || err?.message || err).slice(0, 260)}`);
    }
  }
  try {
    runGit(["worktree", "prune"], root);
  } catch (err) {
    errors.push(`prune:${String(err?.stderr || err?.message || err).slice(0, 200)}`);
  }
  let branchDeleted = false;
  const br = String(branch || "").trim();
  if (deleteBranch && br && !PROTECTED_BRANCHES.has(br) && br.startsWith("orch-wt/")) {
    try {
      runGit(["branch", force ? "-D" : "-d", br], root);
      branchDeleted = true;
    } catch (err) {
      errors.push(`branch:${String(err?.stderr || err?.message || err).slice(0, 200)}`);
    }
  }
  return {
    ok: errors.length === 0,
    mode: "git_worktree",
    repo_root: root,
    worktree_path: target,
    removed,
    branch_deleted: branchDeleted,
    ...(errors.length ? { error: errors.join(" | ") } : {}),
  };
}
