import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { defaultStateRoot } from "./config.mjs";
import { runGit } from "./git.mjs";
import { registerCleanup } from "./runtime.mjs";

export function sanitizeSlug(text) {
  return String(text || "repo")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "repo";
}

export function getSessionsRoot() {
  return path.join(defaultStateRoot(), "sessions");
}

export function getRepoStateDir(repoName) {
  const dir = path.join(defaultStateRoot(), "repos", sanitizeSlug(repoName));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function appendRepoLog(repoName, line) {
  const dir = getRepoStateDir(repoName);
  const ts = new Date().toISOString();
  fs.appendFileSync(path.join(dir, "sync.log"), `${ts} ${line}\n`, "utf8");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function acquireRepoLock(repoName) {
  const lockDir = path.join(defaultStateRoot(), "locks");
  fs.mkdirSync(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, `${sanitizeSlug(repoName)}.lock`);

  const bindLockRelease = () => {
    let released = false;
    const unlink = () => {
      if (released) return;
      released = true;
      try {
        fs.unlinkSync(lockFile);
      } catch {}
    };
    const unregister = registerCleanup(unlink);
    return () => {
      unregister();
      unlink();
    };
  };

  const payload = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
  try {
    fs.writeFileSync(lockFile, payload, { flag: "wx", encoding: "utf8" });
    return bindLockRelease();
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }

  // Recover stale locks left behind by crashed processes.
  try {
    const existing = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    if (!isPidAlive(existing.pid)) {
      fs.unlinkSync(lockFile);
      fs.writeFileSync(lockFile, payload, { flag: "wx", encoding: "utf8" });
      return bindLockRelease();
    }
    throw new Error(
      `Another forksync process (PID ${existing.pid}, started ${existing.createdAt}) holds the lock for "${repoName}".`,
    );
  } catch (readErr) {
    if (readErr.message.includes("holds the lock")) throw readErr;
    fs.unlinkSync(lockFile);
    fs.writeFileSync(lockFile, payload, { flag: "wx", encoding: "utf8" });
    return bindLockRelease();
  }
}

export function createSession(config, plan) {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");
  const rand = crypto.randomBytes(2).toString("hex");
  const sessionId = `${sanitizeSlug(config.name)}-${stamp}-${rand}`;
  const sessionDir = path.join(getSessionsRoot(), sessionId);
  const worktreeDir = path.join(sessionDir, "worktree");
  const branchName = `forksync/sync-${sanitizeSlug(plan.targetVersion || plan.mergeSha.slice(0, 7))}-${stamp}`;

  fs.mkdirSync(sessionDir, { recursive: true });
  runGit(config.repoDir, ["worktree", "add", "--quiet", "-b", branchName, worktreeDir, plan.baseRef]);

  const meta = {
    sessionId,
    status: "in-progress",
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    repoName: config.name,
    repoDir: config.repoDir,
    configPath: config.configPath,
    sessionDir,
    worktreeDir,
    branchName,
    plan,
    conflictedFiles: [],
    verifyResult: null,
    lastVerifiedTreeSha: null,
    handoffPath: path.join(sessionDir, "handoff.md"),
  };
  saveSessionMeta(meta);
  return meta;
}

export function saveSessionMeta(meta) {
  meta.updatedAt = new Date().toISOString();
  fs.writeFileSync(
    path.join(meta.sessionDir, "meta.json"),
    `${JSON.stringify(meta, null, 2)}\n`,
    "utf8",
  );
}

export function resolveSessionDir(sessionRef) {
  const trimmed = String(sessionRef ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing session ID or session directory path.");
  }
  const direct = path.resolve(trimmed);
  if (fs.existsSync(path.join(direct, "meta.json"))) {
    return direct;
  }
  const byId = path.join(getSessionsRoot(), trimmed);
  if (fs.existsSync(path.join(byId, "meta.json"))) {
    return byId;
  }
  throw new Error(`Session not found: "${trimmed}" (looked in ${byId})`);
}

export function loadSessionMeta(sessionRef) {
  const dir = resolveSessionDir(sessionRef);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
  meta.sessionDir = dir;
  return meta;
}

export function listActiveSessions() {
  const root = getSessionsRoot();
  if (!fs.existsSync(root)) return [];
  const sessions = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(root, entry.name, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    try {
      sessions.push(JSON.parse(fs.readFileSync(metaPath, "utf8")));
    } catch {}
  }
  sessions.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return sessions;
}

export function writeHandoffDocument(meta, config) {
  const lines = [
    `# forksync AI Handoff: ${meta.repoName}`,
    "",
    `- **Session ID**: \`${meta.sessionId}\``,
    `- **Status**: \`${meta.status}\``,
    `- **Worktree**: \`${meta.worktreeDir}\``,
    `- **Main Repo**: \`${meta.repoDir}\``,
    `- **Target Update**: \`${meta.plan.baseVersion}\` -> \`${meta.plan.targetLabel || meta.plan.targetVersion}\` (SHA \`${meta.plan.mergeSha}\`)`,
    `- **Fork Invariants Doc**: \`${config.fork.invariantsDoc}\``,
    `- **Publish Mode**: \`${config.publish.mode}\``,
    "",
  ];

  if (meta.conflictedFiles?.length > 0) {
    lines.push("## Conflicted Files", "");
    for (const file of meta.conflictedFiles) {
      lines.push(`- \`${file}\``);
    }
    lines.push("");
  }

  if (meta.verifyResult && !meta.verifyResult.ok) {
    lines.push("## Failed Verification Step", "");
    lines.push(`- **Step**: \`${meta.verifyResult.failedStep?.name}\``);
    lines.push(`- **Command**: \`${meta.verifyResult.failedStep?.run}\``);
    lines.push(`- **Log File**: \`${meta.verifyResult.failedStep?.logPath}\``);
    if (meta.verifyResult.failedStep?.tail) {
      lines.push("", "```text", meta.verifyResult.failedStep.tail, "```", "");
    }
  }

  if (meta.plan.upstreamCommits?.length > 0) {
    lines.push("## Upstream Commits", "");
    for (const c of meta.plan.upstreamCommits.slice(0, 30)) {
      lines.push(`- ${c}`);
    }
    if (meta.plan.commitCount > 30) {
      lines.push(`- ... (${meta.plan.commitCount} commits total)`);
    }
    lines.push("");
  }

  if (config.ai.rules.length > 0 || config.ai.instructions) {
    lines.push("## Repository-Specific Rules", "");
    for (const rule of config.ai.rules) {
      lines.push(`- ${rule}`);
    }
    if (config.ai.instructions) {
      lines.push("", config.ai.instructions.trim());
    }
    lines.push("");
  }

  lines.push(
    "## Required Finish Commands (NEVER run raw `git push`)",
    "",
    "1. Enter worktree, resolve conflicts/failures while preserving both upstream features and fork invariants, `git add` resolved files, and verify locally.",
    "2. If ready to publish:",
    "```bash",
    `forksync publish ${meta.sessionId} --note "<one-sentence summary of conflict resolution / adaptations>"`,
    "```",
    "3. If blocked and cannot pass verification safely:",
    "```bash",
    `forksync fail ${meta.sessionId} --reason "<concise failure reason>"`,
    "```",
    "",
  );

  const content = lines.join("\n");
  fs.writeFileSync(meta.handoffPath, content, "utf8");
  return content;
}

export function cleanupSession(meta, options = {}) {
  if (meta.worktreeDir && fs.existsSync(meta.worktreeDir)) {
    runGit(meta.repoDir, ["worktree", "remove", "--force", meta.worktreeDir], {
      allowFailure: true,
    });
  }
  if (meta.branchName) {
    runGit(meta.repoDir, ["branch", "-D", meta.branchName], { allowFailure: true });
  }
  if (!options.keepSessionDir && meta.sessionDir && fs.existsSync(meta.sessionDir)) {
    fs.rmSync(meta.sessionDir, { recursive: true, force: true });
  }
}

export function writeLastStatus(repoName, record) {
  const dir = getRepoStateDir(repoName);
  fs.writeFileSync(
    path.join(dir, "last-status.json"),
    `${JSON.stringify({ ...record, recordedAt: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  );
}

export function readLastStatus(repoName) {
  const file = path.join(getRepoStateDir(repoName), "last-status.json");
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
