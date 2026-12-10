import {
  commandExists,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_NETWORK_TIMEOUT_MS,
  execCmd,
  execShellAsync,
  gitNetworkEnv,
  hasMergeHead,
  isAncestor,
  listConflictedFiles,
  readRemoteRefSha,
  revParse,
  runGit,
  safeFastForwardLocalRepo,
} from "./git.mjs";
import { renderTemplate } from "./notify.mjs";
import { sanitizeSlug } from "./session.mjs";
import { runVerificationSuite } from "./verify.mjs";

function buildTemplateVars(config, meta, extra = {}) {
  const target = meta.plan.targetTag || meta.plan.targetLabel || meta.plan.targetVersion || "upstream";
  const version = meta.plan.targetVersion || meta.plan.mergeSha.slice(0, 9);
  return {
    repoName: config.name,
    target,
    targetVersion: version,
    version,
    baseVersion: meta.plan.baseVersion || "",
    targetSlug: sanitizeSlug(target),
    upstreamSha: meta.plan.mergeSha,
    branch: config.fork.branch,
    ...extra,
  };
}

function finalizeWorktreeCommit(config, meta) {
  const wt = meta.worktreeDir;
  const conflicts = listConflictedFiles(wt);
  if (conflicts.length > 0) {
    throw new Error(`Unresolved merge conflicts remain:\n${conflicts.map((f) => `  - ${f}`).join("\n")}`);
  }

  const vars = buildTemplateVars(config, meta);
  const mergeMsg = renderTemplate(config.fork.commitMessage, vars);
  const adaptMsg = renderTemplate(config.fork.adaptCommitMessage, vars);

  if (hasMergeHead(wt)) {
    runGit(wt, ["add", "-A"]);
    runGit(wt, ["commit", "--no-edit", "-m", mergeMsg]);
  } else {
    const dirty = runGit(wt, ["status", "--porcelain"]).stdout.trim();
    if (dirty) {
      runGit(wt, ["add", "-A"]);
      const secondParent = runGit(wt, ["rev-parse", "--verify", "HEAD^2"], { allowFailure: true });
      if (secondParent.status === 0 && secondParent.stdout.trim() === meta.plan.mergeSha) {
        runGit(wt, ["commit", "--amend", "--no-edit"]);
      } else {
        runGit(wt, ["commit", "-m", adaptMsg]);
      }
    }
  }

  if (!isAncestor(wt, meta.plan.mergeSha, "HEAD")) {
    throw new Error(
      `Worktree HEAD does not contain target upstream commit ${meta.plan.mergeSha}.`,
    );
  }
}

function closeFailureIssuesIfConfigured(config, meta, headSha) {
  const labels = config.publish.closeFailureIssueLabels || [];
  const ghRepo = config.fork.githubRepo;
  if (labels.length === 0 || !ghRepo || !commandExists("gh")) return;

  const check = execCmd(
    "gh",
    ["repo", "view", ghRepo, "--json", "hasIssuesEnabled", "--jq", ".hasIssuesEnabled"],
    { allowFailure: true, env: config.env },
  );
  if (check.status !== 0 || check.stdout.trim() !== "true") return;

  for (const label of labels) {
    const list = execCmd(
      "gh",
      ["issue", "list", "-R", ghRepo, "--state", "open", "--label", label, "--json", "number", "--jq", ".[].number"],
      { allowFailure: true, env: config.env },
    );
    const numbers = list.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const num of numbers) {
      execCmd(
        "gh",
        [
          "issue",
          "close",
          num,
          "-R",
          ghRepo,
          "--comment",
          `已由 forksync 合入上游 ${meta.plan.targetLabel || meta.plan.targetVersion}（${headSha.slice(0, 9)}）。`,
        ],
        { allowFailure: true, env: config.env },
      );
    }
  }
}

export async function executePublish(config, meta, options = {}) {
  const wt = meta.worktreeDir;
  finalizeWorktreeCommit(config, meta);
  const netEnv = gitNetworkEnv(config.env);
  const hookIdleMs =
    config.verify?.idleTimeoutSec !== undefined
      ? config.verify.idleTimeoutSec * 1000
      : DEFAULT_IDLE_TIMEOUT_MS;

  const hookEnv = {
    ...netEnv,
    FORKSYNC_REPO_DIR: config.repoDir,
    FORKSYNC_REPO_NAME: config.name,
    FORKSYNC_WORKTREE: wt,
    FORKSYNC_SESSION_ID: meta.sessionId,
    FORKSYNC_BASE_BRANCH: config.fork.branch,
    FORKSYNC_ORIGIN_REMOTE: config.fork.originRemote,
    FORKSYNC_BASE_VERSION: meta.plan.baseVersion || "",
    FORKSYNC_TARGET_VERSION: meta.plan.targetVersion || "",
    FORKSYNC_TARGET_TAG: meta.plan.targetTag || "",
    FORKSYNC_TARGET_LABEL: meta.plan.targetLabel || "",
    FORKSYNC_UPSTREAM_SHA: meta.plan.mergeSha,
    FORKSYNC_MODE: options.mode || "ai",
  };

  if (config.publish.prePublishCommand) {
    await execShellAsync(config.publish.prePublishCommand, {
      cwd: wt,
      env: hookEnv,
      idleTimeoutMs: hookIdleMs,
    });
    finalizeWorktreeCommit(config, meta);
  }

  // Re-run hard verification gate whenever tree changed since clean run.
  const currentTreeSha = runGit(wt, ["rev-parse", "HEAD^{tree}"]).stdout.trim();
  let verifyResult = meta.verifyResult;
  if (!verifyResult?.ok || meta.lastVerifiedTreeSha !== currentTreeSha || options.forceVerify) {
    verifyResult = await runVerificationSuite(config, meta, { logPrefix: "publish-verify" });
    if (!verifyResult.ok) {
      const err = new Error(
        `Publish gate failed at "${verifyResult.failedStep?.name}": ${verifyResult.summary}`,
      );
      err.verifyResult = verifyResult;
      throw err;
    }
  }

  if (config.publish.preCheckCommand) {
    await execShellAsync(config.publish.preCheckCommand, {
      cwd: wt,
      env: hookEnv,
      idleTimeoutMs: hookIdleMs,
    });
  }

  const headSha = revParse(wt, "HEAD");
  const vars = buildTemplateVars(config, meta, { headSha: headSha.slice(0, 9) });
  const origin = config.fork.originRemote;
  const forkBranch = config.fork.branch;
  const mode = config.publish.mode;

  let prUrl = null;
  let tag = null;
  let releaseUrl = null;
  let eventType = options.mode === "clean" ? "synced_clean" : "synced_ai";

  if (mode === "direct-push") {
    const pushArgs = ["push", origin, `HEAD:refs/heads/${forkBranch}`];
    if (config.fork.mirrorUpstreamBranch) {
      pushArgs.push(`${meta.plan.mergeSha}:refs/heads/${config.fork.mirrorUpstreamBranch}`);
    }
    runGit(wt, pushArgs, { env: netEnv, timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS });
    const remoteSha = readRemoteRefSha(wt, origin, `refs/heads/${forkBranch}`);
    if (remoteSha && remoteSha !== headSha) {
      throw new Error(
        `Remote readback mismatch for ${origin}/${forkBranch}: expected ${headSha}, got ${remoteSha}`,
      );
    }
  } else if (mode === "pull-request") {
    const prBranch = renderTemplate(config.publish.prBranchTemplate, vars);
    const prTitle = renderTemplate(config.publish.prTitleTemplate, vars);
    runGit(wt, ["push", "-u", origin, `HEAD:refs/heads/${prBranch}`], {
      env: netEnv,
      timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS,
    });
    if (commandExists("gh") && config.fork.githubRepo) {
      const existing = execCmd(
        "gh",
        [
          "pr",
          "list",
          "-R",
          config.fork.githubRepo,
          "--base",
          forkBranch,
          "--head",
          prBranch,
          "--state",
          "open",
          "--json",
          "number,url",
        ],
        { allowFailure: true, env: config.env },
      );
      const list = existing.status === 0 ? JSON.parse(existing.stdout || "[]") : [];
      const body = [
        `## Upstream Sync: ${meta.plan.targetLabel || meta.plan.targetVersion}`,
        "",
        `- **Base**: \`${meta.plan.baseVersion}\` -> **Target**: \`${meta.plan.targetVersion}\` (\`${meta.plan.mergeSha.slice(0, 9)}\`)`,
        `- **Verification**: ${verifyResult.summary}`,
        options.note ? `- **Notes**: ${options.note}` : null,
      ]
        .filter(Boolean)
        .join("\n");

      if (list.length > 0) {
        execCmd(
          "gh",
          ["pr", "edit", String(list[0].number), "-R", config.fork.githubRepo, "--title", prTitle, "--body", body],
          { env: config.env },
        );
        prUrl = list[0].url;
      } else {
        const created = execCmd(
          "gh",
          [
            "pr",
            "create",
            "-R",
            config.fork.githubRepo,
            "--base",
            forkBranch,
            "--head",
            prBranch,
            "--title",
            prTitle,
            "--body",
            body,
          ],
          { env: config.env },
        );
        prUrl = created.stdout.trim();
      }
    }
    eventType = "pr_opened";
  } else if (mode === "tag-release") {
    const pushArgs = ["push", origin, `HEAD:refs/heads/${forkBranch}`];
    if (config.fork.mirrorUpstreamBranch) {
      pushArgs.push(`${meta.plan.mergeSha}:refs/heads/${config.fork.mirrorUpstreamBranch}`);
    }
    runGit(wt, pushArgs, { env: netEnv, timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS });
    tag = renderTemplate(config.publish.tagTemplate, vars);
    const tagMsg = renderTemplate(config.publish.tagMessage, vars);
    runGit(wt, ["tag", "-a", tag, headSha, "-m", tagMsg]);
    runGit(wt, ["push", origin, `refs/tags/${tag}`], {
      env: netEnv,
      timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS,
    });
    const remoteTagSha = readRemoteRefSha(wt, origin, `refs/tags/${tag}`);
    if (!remoteTagSha) {
      throw new Error(`Remote tag readback failed for ${tag}`);
    }
  } else if (mode === "release-hook") {
    if (config.publish.pushBranchBeforeReleaseHook) {
      const pushArgs = ["push", origin, `HEAD:refs/heads/${forkBranch}`];
      if (config.fork.mirrorUpstreamBranch) {
        pushArgs.push(`${meta.plan.mergeSha}:refs/heads/${config.fork.mirrorUpstreamBranch}`);
      }
      runGit(wt, pushArgs, { env: netEnv, timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS });
    }
    const hookRes = await execShellAsync(config.publish.releaseCommand, {
      cwd: wt,
      env: { ...hookEnv, FORKSYNC_HEAD_SHA: headSha },
      idleTimeoutMs: hookIdleMs,
    });
    const outText = hookRes.stdout.trim();
    // Parse optional JSON or key=value lines emitted by releaseCommand (e.g. TAG=..., RELEASE_URL=...).
    if (outText.startsWith("{")) {
      try {
        const parsed = JSON.parse(outText);
        if (parsed.tag) tag = String(parsed.tag);
        if (parsed.releaseUrl) releaseUrl = String(parsed.releaseUrl);
      } catch {}
    } else {
      const tagMatch = outText.match(/(?:^|\n)TAG=(\S+)/);
      const urlMatch = outText.match(/(?:^|\n)RELEASE_URL=(\S+)/);
      if (tagMatch) tag = tagMatch[1];
      if (urlMatch) releaseUrl = urlMatch[1];
    }
  }

  let readbackOutput = null;
  if (config.publish.readbackCommand) {
    const rb = await execShellAsync(config.publish.readbackCommand, {
      cwd: wt,
      env: {
        ...hookEnv,
        FORKSYNC_HEAD_SHA: headSha,
        FORKSYNC_TAG: tag || "",
        FORKSYNC_PR_URL: prUrl || "",
      },
      allowFailure: true,
      idleTimeoutMs: hookIdleMs,
    });
    readbackOutput = rb.stdout.trim();
    if (!releaseUrl) {
      const m = readbackOutput.match(/https:\/\/\S+/);
      if (m) releaseUrl = m[0];
    }
  }

  let localSync = null;
  if (mode !== "pull-request") {
    localSync = safeFastForwardLocalRepo(config.repoDir, {
      originRemote: origin,
      forkBranch,
      mirrorUpstreamBranch: config.fork.mirrorUpstreamBranch,
      upstreamSha: meta.plan.mergeSha,
    });
    closeFailureIssuesIfConfigured(config, meta, headSha);
  }

  let localSyncNote = null;
  if (localSync?.skippedReason === "local-branch-ahead-or-diverged") {
    localSyncNote = `本地 ${forkBranch} 有未推送提交，已保留本地工作区未覆盖，空闲时请合并 origin/${forkBranch}`;
  } else if (localSync?.skippedReason === "working-tree-dirty") {
    localSyncNote = "本地工作区存在未提交改动，已跳过本地快进";
  }

  return {
    eventType,
    headSha,
    tag,
    prUrl,
    releaseUrl,
    readbackOutput,
    verifyResult,
    localSync,
    localSyncNote,
  };
}
