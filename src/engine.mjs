import fs from "node:fs";
import path from "node:path";

import {
  defaultRegistryPath,
  expandHome,
  loadRegistry,
  loadRepoConfig,
  mergeRuntimeDefaults,
} from "./config.mjs";
import { escalateToAgent } from "./escalate.mjs";
import {
  commandExists,
  hasColocatedJj,
  listConflictedFiles,
  runGit,
} from "./git.mjs";
import { dispatchNotifications, renderTemplate } from "./notify.mjs";
import { executePublish } from "./publish.mjs";
import { resolveSyncPlan } from "./resolve.mjs";
import {
  acquireRepoLock,
  appendRepoLog,
  cleanupSession,
  createSession,
  getRepoStateDir,
  listActiveSessions,
  loadSessionMeta,
  readLastStatus,
  sanitizeSlug,
  saveSessionMeta,
  writeHandoffDocument,
  writeLastStatus,
} from "./session.mjs";
import { runVerificationSuite } from "./verify.mjs";
import { stringifyYaml } from "./yaml.mjs";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_NEEDS_AI = 2;

function loadMergedConfigForRepo(repoDir, options = {}) {
  const baseConfig = loadRepoConfig(repoDir, { configPath: options.configPath || null });
  const explicitRegistry = Boolean(options.registry || options.registryPath);
  let registry = options.registry || null;
  if (!registry) {
    const candidate = options.registryPath || defaultRegistryPath();
    if (candidate && fs.existsSync(candidate)) {
      try {
        registry = loadRegistry(candidate);
      } catch {}
    }
  }
  const matchedEntry = registry?.repos?.find((r) => path.resolve(r.path) === baseConfig.repoDir) || null;
  // Auto-discovered host registry defaults only apply to repos registered in it, so ad-hoc/temp repos never trigger personal notifiers or escalators.
  if (!explicitRegistry && !matchedEntry) {
    return { config: baseConfig, registryPath: null };
  }
  const merged = mergeRuntimeDefaults(baseConfig, registry, matchedEntry);
  return { config: merged, registryPath: registry?.path || null };
}

export function checkRepo(repoDir, options = {}) {
  const { config } = loadMergedConfigForRepo(repoDir, options);
  const plan = resolveSyncPlan(config, {
    noFetch: Boolean(options.noFetch),
    target: options.target || null,
    force: Boolean(options.force),
    allowTagFallback: Boolean(options.allowTagFallback),
  });
  return { config, plan };
}

export async function runRepo(repoDir, options = {}) {
  const { config, registryPath } = loadMergedConfigForRepo(repoDir, options);
  let releaseLock = acquireRepoLock(config.name);
  const unlockOnce = () => {
    if (releaseLock) {
      const fn = releaseLock;
      releaseLock = null;
      fn();
    }
  };

  try {
    const plan = resolveSyncPlan(config, {
      noFetch: Boolean(options.noFetch),
      target: options.target || null,
      force: Boolean(options.force),
      allowTagFallback: Boolean(options.allowTagFallback),
    });

    if (plan.waiting) {
      appendRepoLog(
        config.name,
        `[waiting] target=${plan.targetLabel} reason=${plan.reason}`,
      );
      writeLastStatus(config.name, {
        status: "WAITING",
        baseVersion: plan.baseVersion,
        targetVersion: plan.targetVersion,
        reason: plan.reason,
      });
      return { exitCode: EXIT_OK, status: "WAITING", plan };
    }

    if (!plan.needed) {
      appendRepoLog(
        config.name,
        `[no-change] base=${plan.baseVersion} reason=${plan.reason}`,
      );
      writeLastStatus(config.name, {
        status: "NO_CHANGE",
        baseVersion: plan.baseVersion,
        targetVersion: plan.targetVersion,
        reason: plan.reason,
      });
      return { exitCode: EXIT_OK, status: "NO_CHANGE", plan };
    }

    if (options.dryRun) {
      return { exitCode: EXIT_OK, status: "DRY_RUN", plan };
    }

    const meta = createSession(config, plan);
    meta.registryPath = registryPath;
    saveSessionMeta(meta);

    const mergeMsg = renderTemplate(config.fork.commitMessage, {
      repoName: config.name,
      target: plan.targetTag || plan.targetLabel || plan.targetVersion || "upstream",
      targetVersion: plan.targetVersion || plan.mergeSha.slice(0, 9),
      version: plan.targetVersion || plan.mergeSha.slice(0, 9),
      baseVersion: plan.baseVersion || "",
      targetSlug: sanitizeSlug(plan.targetTag || plan.targetVersion || "upstream"),
      upstreamSha: plan.mergeSha,
      branch: config.fork.branch,
    });

    const mergeRes = runGit(
      meta.worktreeDir,
      ["merge", "--no-ff", "--no-edit", "-m", mergeMsg, plan.mergeSha],
      { allowFailure: true, env: config.env },
    );

    if (mergeRes.status !== 0) {
      const conflicts = listConflictedFiles(meta.worktreeDir);
      if (conflicts.length === 0) {
        const detail = (mergeRes.stderr || mergeRes.stdout || "git merge failed").trim();
        cleanupSession(meta);
        throw new Error(`git merge failed without conflict markers: ${detail}`);
      }

      meta.status = "CONFLICT";
      meta.conflictedFiles = conflicts;
      saveSessionMeta(meta);
      writeHandoffDocument(meta, config);
      appendRepoLog(
        config.name,
        `[conflict] session=${meta.sessionId} ${plan.baseVersion}->${plan.targetVersion} files=(${conflicts.join(" ")})`,
      );
      writeLastStatus(config.name, {
        status: "CONFLICT",
        sessionId: meta.sessionId,
        baseVersion: plan.baseVersion,
        targetVersion: plan.targetVersion,
        conflictedFiles: conflicts,
      });

      // Release lock before invoking escalator so synchronous agents can call `forksync publish|fail`.
      unlockOnce();
      return handleEscalationOutcome(config, meta, options);
    }

    const verifyResult = await runVerificationSuite(config, meta, { logPrefix: "verify" });
    meta.verifyResult = verifyResult;
    if (!verifyResult.ok) {
      meta.status = "VERIFY_FAILED";
      saveSessionMeta(meta);
      writeHandoffDocument(meta, config);
      appendRepoLog(
        config.name,
        `[verify-failed] session=${meta.sessionId} ${plan.baseVersion}->${plan.targetVersion} step=${verifyResult.failedStep?.name}`,
      );
      writeLastStatus(config.name, {
        status: "VERIFY_FAILED",
        sessionId: meta.sessionId,
        baseVersion: plan.baseVersion,
        targetVersion: plan.targetVersion,
        failedStep: verifyResult.failedStep?.name,
      });

      unlockOnce();
      return handleEscalationOutcome(config, meta, options);
    }

    meta.lastVerifiedTreeSha = runGit(meta.worktreeDir, ["rev-parse", "HEAD^{tree}"]).stdout.trim();
    saveSessionMeta(meta);

    if (config.publish.requireAiBeforePublish) {
      meta.status = "NEEDS_AI_PUBLISH";
      saveSessionMeta(meta);
      writeHandoffDocument(meta, config);
      appendRepoLog(
        config.name,
        `[needs-ai-publish] session=${meta.sessionId} ${plan.baseVersion}->${plan.targetVersion}`,
      );
      writeLastStatus(config.name, {
        status: "NEEDS_AI_PUBLISH",
        sessionId: meta.sessionId,
        baseVersion: plan.baseVersion,
        targetVersion: plan.targetVersion,
      });

      unlockOnce();
      return handleEscalationOutcome(config, meta, options);
    }

    const pub = await executePublish(config, meta, { mode: "clean" });
    const event = {
      event: pub.eventType,
      repoName: config.name,
      repoDir: config.repoDir,
      baseVersion: plan.baseVersion,
      targetVersion: plan.targetVersion,
      targetLabel: plan.targetLabel,
      upstreamSha: plan.mergeSha,
      headSha: pub.headSha,
      tag: pub.tag,
      prUrl: pub.prUrl,
      releaseUrl: pub.releaseUrl,
      verifySummary: pub.verifyResult.summary,
      localSyncNote: pub.localSyncNote,
    };
    const notifications = await dispatchNotifications(config, event, {
      noNotify: Boolean(options.noNotify),
    });

    appendRepoLog(
      config.name,
      `[published] mode=clean event=${pub.eventType} ${plan.baseVersion}->${plan.targetVersion} head=${pub.headSha.slice(0, 9)} tag=${pub.tag || "-"}`,
    );
    writeLastStatus(config.name, {
      status: pub.eventType.toUpperCase(),
      baseVersion: plan.baseVersion,
      targetVersion: plan.targetVersion,
      headSha: pub.headSha,
      tag: pub.tag,
      prUrl: pub.prUrl,
      releaseUrl: pub.releaseUrl,
    });
    cleanupSession(meta);

    return {
      exitCode: EXIT_OK,
      status: pub.eventType.toUpperCase(),
      plan,
      publish: pub,
      notifications,
    };
  } finally {
    unlockOnce();
  }
}

function handleEscalationOutcome(config, meta, options) {
  if (!options.escalate) {
    return {
      exitCode: EXIT_NEEDS_AI,
      status: meta.status,
      sessionId: meta.sessionId,
      worktreeDir: meta.worktreeDir,
      handoffPath: meta.handoffPath,
      plan: meta.plan,
      conflictedFiles: meta.conflictedFiles,
      verifyResult: meta.verifyResult,
    };
  }

  const escalation = escalateToAgent(config, meta);
  // If a synchronous escalator already published or failed the session, meta.json will be gone.
  const stillActive = fs.existsSync(path.join(meta.sessionDir, "meta.json"));
  if (!stillActive) {
    const finalStatus = readLastStatus(config.name);
    return {
      exitCode: escalation.ok ? EXIT_OK : EXIT_ERROR,
      status: finalStatus?.status || "HANDLED_BY_AGENT",
      sessionId: meta.sessionId,
      plan: meta.plan,
      escalation,
      finalStatus,
    };
  }

  appendRepoLog(
    config.name,
    `[escalated] session=${meta.sessionId} ok=${escalation.ok} detail=${escalation.detail.slice(0, 120)}`,
  );
  return {
    exitCode: escalation.invoked && escalation.ok ? EXIT_OK : escalation.invoked ? EXIT_ERROR : EXIT_NEEDS_AI,
    status: escalation.invoked && escalation.ok ? "ESCALATED" : meta.status,
    sessionId: meta.sessionId,
    worktreeDir: meta.worktreeDir,
    handoffPath: meta.handoffPath,
    plan: meta.plan,
    conflictedFiles: meta.conflictedFiles,
    verifyResult: meta.verifyResult,
    escalation,
  };
}

export async function publishSession(sessionRef, options = {}) {
  const meta = loadSessionMeta(sessionRef);
  const { config } = loadMergedConfigForRepo(meta.repoDir, {
    configPath: meta.configPath,
    registryPath: options.registryPath || meta.registryPath || null,
  });

  const releaseLock = acquireRepoLock(config.name);
  try {
    const pub = await executePublish(config, meta, {
      mode: "ai",
      note: options.note || "",
      forceVerify: Boolean(options.forceVerify),
    });

    const event = {
      event: pub.eventType,
      repoName: config.name,
      repoDir: config.repoDir,
      baseVersion: meta.plan.baseVersion,
      targetVersion: meta.plan.targetVersion,
      targetLabel: meta.plan.targetLabel,
      upstreamSha: meta.plan.mergeSha,
      headSha: pub.headSha,
      tag: pub.tag,
      prUrl: pub.prUrl,
      releaseUrl: pub.releaseUrl,
      verifySummary: pub.verifyResult.summary,
      note: options.note || "",
      localSyncNote: pub.localSyncNote,
    };
    const notifications = await dispatchNotifications(config, event, {
      noNotify: Boolean(options.noNotify),
    });

    appendRepoLog(
      config.name,
      `[published] mode=ai event=${pub.eventType} ${meta.plan.baseVersion}->${meta.plan.targetVersion} head=${pub.headSha.slice(0, 9)} tag=${pub.tag || "-"} note=${options.note || ""}`,
    );
    writeLastStatus(config.name, {
      status: pub.eventType.toUpperCase(),
      baseVersion: meta.plan.baseVersion,
      targetVersion: meta.plan.targetVersion,
      headSha: pub.headSha,
      tag: pub.tag,
      prUrl: pub.prUrl,
      releaseUrl: pub.releaseUrl,
      note: options.note || "",
    });
    cleanupSession(meta);

    return {
      exitCode: EXIT_OK,
      status: pub.eventType.toUpperCase(),
      sessionId: meta.sessionId,
      plan: meta.plan,
      publish: pub,
      notifications,
    };
  } finally {
    releaseLock();
  }
}

export async function failSession(sessionRef, options = {}) {
  const meta = loadSessionMeta(sessionRef);
  const { config } = loadMergedConfigForRepo(meta.repoDir, {
    configPath: meta.configPath,
    registryPath: options.registryPath || meta.registryPath || null,
  });
  const reason = options.reason || "Automated conflict resolution or verification failed";

  const releaseLock = acquireRepoLock(config.name);
  try {
    const repoStateDir = getRepoStateDir(config.name);
    const savedLogPath = path.join(repoStateDir, "last-failure.log");
    for (const candidate of ["publish-verify.log", "verify.log"]) {
      const src = path.join(meta.sessionDir, candidate);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, savedLogPath);
        break;
      }
    }

    const event = {
      event: "failed",
      repoName: config.name,
      repoDir: config.repoDir,
      baseVersion: meta.plan.baseVersion,
      targetVersion: meta.plan.targetVersion,
      targetLabel: meta.plan.targetLabel,
      upstreamSha: meta.plan.mergeSha,
      reason,
      failureLogPath: fs.existsSync(savedLogPath) ? savedLogPath : null,
    };
    const notifications = await dispatchNotifications(config, event, {
      noNotify: Boolean(options.noNotify),
    });

    appendRepoLog(
      config.name,
      `[failed] session=${meta.sessionId} ${meta.plan.baseVersion}->${meta.plan.targetVersion} reason=${reason}`,
    );
    writeLastStatus(config.name, {
      status: "FAILED",
      baseVersion: meta.plan.baseVersion,
      targetVersion: meta.plan.targetVersion,
      reason,
      failureLogPath: event.failureLogPath,
    });
    cleanupSession(meta, { keepSessionDir: Boolean(options.keepWorktree) });

    return {
      exitCode: EXIT_OK,
      status: "FAILED_NOTIFIED",
      sessionId: meta.sessionId,
      reason,
      notifications,
    };
  } finally {
    releaseLock();
  }
}

export async function runAll(options = {}) {
  const registry = loadRegistry(options.registryPath || null);
  const results = [];
  let worstExit = EXIT_OK;

  for (const entry of registry.repos) {
    if (!entry.enabled) {
      results.push({ path: entry.path, status: "DISABLED", exitCode: EXIT_OK });
      continue;
    }
    try {
      const res = await runRepo(entry.path, {
        ...options,
        configPath: entry.configPath || null,
        registry,
      });
      results.push({
        name: entry.name || res.plan?.repoName || path.basename(entry.path),
        path: entry.path,
        ...res,
      });
      if (res.exitCode === EXIT_ERROR) {
        worstExit = EXIT_ERROR;
      } else if (res.exitCode === EXIT_NEEDS_AI && worstExit === EXIT_OK) {
        worstExit = EXIT_NEEDS_AI;
      }
    } catch (err) {
      results.push({
        name: entry.name || path.basename(entry.path),
        path: entry.path,
        status: "ERROR",
        exitCode: EXIT_ERROR,
        error: err.message,
      });
      worstExit = EXIT_ERROR;
    }
  }

  return { exitCode: worstExit, registryPath: registry.path, results };
}

export function getStatus(options = {}) {
  const activeSessions = listActiveSessions();
  const repos = [];
  const regPath = options.registryPath || defaultRegistryPath();
  if (fs.existsSync(regPath)) {
    try {
      const reg = loadRegistry(regPath);
      for (const entry of reg.repos) {
        let name = entry.name || path.basename(entry.path);
        try {
          const cfg = loadRepoConfig(entry.path, { configPath: entry.configPath || null });
          name = cfg.name;
        } catch {}
        repos.push({
          name,
          path: entry.path,
          enabled: entry.enabled,
          lastStatus: readLastStatus(name),
        });
      }
    } catch {}
  }
  return { activeSessions, repos };
}

export function runDoctor(options = {}) {
  const checks = [];
  checks.push({
    name: "node",
    ok: Number.parseInt(process.versions.node.split(".")[0], 10) >= 22,
    detail: process.version,
  });
  checks.push({
    name: "git",
    ok: commandExists("git"),
    detail: commandExists("git") ? runGit(process.cwd(), ["--version"], { allowFailure: true }).stdout.trim() : "missing",
  });
  checks.push({
    name: "gh",
    ok: commandExists("gh"),
    optional: true,
    detail: commandExists("gh") ? "installed" : "not installed (only needed for pull-request / github-issue)",
  });
  checks.push({
    name: "mergiraf",
    ok: commandExists("mergiraf"),
    optional: true,
    detail: commandExists("mergiraf") ? "installed (syntax-aware merges available)" : "not installed (optional)",
  });

  if (options.repoDir) {
    try {
      const { config } = loadMergedConfigForRepo(options.repoDir, options);
      checks.push({
        name: `repo:${config.name}`,
        ok: true,
        detail: `${config.configPath} (strategy=${config.upstream.strategy}, publish=${config.publish.mode}, jj=${hasColocatedJj(config.repoDir)})`,
      });
    } catch (err) {
      checks.push({ name: "repo", ok: false, detail: err.message });
    }
  }

  const regPath = options.registryPath || defaultRegistryPath();
  if (fs.existsSync(regPath)) {
    try {
      const reg = loadRegistry(regPath);
      checks.push({
        name: "registry",
        ok: true,
        detail: `${reg.path} (${reg.repos.length} repo(s), escalator=${reg.escalator ? reg.escalator.type || "command" : "none"}, notifiers=${reg.notifiers.length})`,
      });
      for (const entry of reg.repos) {
        try {
          const cfg = loadRepoConfig(entry.path, { configPath: entry.configPath || null });
          checks.push({
            name: `repo:${cfg.name}`,
            ok: true,
            detail: `${entry.enabled ? "enabled" : "disabled"} | strategy=${cfg.upstream.strategy} | publish=${cfg.publish.mode}`,
          });
        } catch (err) {
          checks.push({
            name: `repo:${entry.path}`,
            ok: false,
            optional: !entry.enabled,
            detail: `${entry.enabled ? "" : "[disabled] "}${err.message}`,
          });
        }
      }
    } catch (err) {
      checks.push({ name: "registry", ok: false, detail: err.message });
    }
  } else {
    checks.push({
      name: "registry",
      ok: true,
      optional: true,
      detail: `not found at ${regPath} (optional for single-repo mode)`,
    });
  }

  const ok = checks.every((c) => c.ok || c.optional);
  return { ok, checks };
}

export function initRepoConfig(repoDir, options = {}) {
  const absRepoDir = path.resolve(expandHome(repoDir));
  const outPath = path.join(absRepoDir, ".forksync.yaml");
  if (fs.existsSync(outPath) && !options.force) {
    throw new Error(`${outPath} already exists (pass --force to overwrite).`);
  }

  const strategy = options.strategy || "semver-tag";
  const publishMode = options.publishMode || "direct-push";
  const name = options.name || path.basename(absRepoDir);
  const upstreamUrl = options.upstreamUrl || "https://github.com/OWNER/UPSTREAM.git";

  const template = {
    version: 1,
    name,
    upstream:
      strategy === "subtree"
        ? {
            url: upstreamUrl,
            branch: "main",
            strategy: "subtree",
            prefix: options.prefix || "packages/my-pkg",
            versionFile: "package.json",
          }
        : strategy === "semver-tag"
          ? {
              url: upstreamUrl,
              remote: "upstream",
              branch: "main",
              strategy: "semver-tag",
              bumpPolicy: "minor",
              versionFile: "package.json",
              reconcile: { enabled: true },
            }
          : {
              url: upstreamUrl,
              remote: "upstream",
              branch: "main",
              strategy: "branch",
              versionFile: "package.json",
            },
    fork: {
      originRemote: "origin",
      branch: options.branch || "main",
      invariantsDoc: "FORK.md",
      commitMessage: "merge(sync): sync upstream {target}",
    },
    verify: {
      commands: [{ name: "test", run: "npm test" }],
    },
    publish:
      publishMode === "release-hook"
        ? {
            mode: "release-hook",
            releaseCommand: "./scripts/release.sh --push",
          }
        : publishMode === "pull-request"
          ? {
              mode: "pull-request",
              prBranchTemplate: "chore/sync-upstream-{targetSlug}",
            }
          : {
              mode: "direct-push",
            },
    ai: {
      rules: [
        "Preserve both upstream features and all fork invariants documented in FORK.md.",
        "Never weaken or delete upstream tests to make verification pass.",
        "Remove redundant fork patches if upstream has natively implemented the same fix.",
      ],
    },
  };

  const content = `# forksync configuration — see https://github.com/Laokashouji/forksync\n${stringifyYaml(template)}\n`;
  fs.writeFileSync(outPath, content, "utf8");
  return { path: outPath, content };
}
