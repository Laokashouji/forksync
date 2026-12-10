import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_STEP_TIMEOUT_MS,
  execShellAsync,
  listChangedFilesBetween,
} from "./git.mjs";
import { sanitizeSlug } from "./session.mjs";

function tailText(text, maxLines = 60) {
  const lines = String(text ?? "").split(/\r?\n/);
  return lines.slice(-maxLines).join("\n").trim();
}

function shouldRunSetup(setup, worktreeDir, baseSha) {
  if (!setup) return false;
  if (setup.when === "always") return true;
  if (setup.missingPath && !fs.existsSync(path.join(worktreeDir, setup.missingPath))) {
    return true;
  }
  if (setup.watchFiles.length > 0 && baseSha) {
    const changed = new Set(listChangedFilesBetween(worktreeDir, baseSha, "HEAD"));
    if (setup.watchFiles.some((file) => changed.has(file))) {
      return true;
    }
  }
  return false;
}

function resolveStepTimeoutMs(stepSec, defaultSec, fallbackMs) {
  if (stepSec !== null && stepSec !== undefined) return stepSec * 1000;
  if (defaultSec !== null && defaultSec !== undefined) return defaultSec * 1000;
  return fallbackMs;
}

export async function runVerificationSuite(config, meta, options = {}) {
  const logPrefix = options.logPrefix || "verify";
  const steps = [];
  const baseEnv = {
    ...config.env,
    FORKSYNC_REPO_DIR: config.repoDir,
    FORKSYNC_WORKTREE: meta.worktreeDir,
    FORKSYNC_SESSION_ID: meta.sessionId,
    FORKSYNC_TARGET_VERSION: meta.plan.targetVersion || "",
    FORKSYNC_BASE_VERSION: meta.plan.baseVersion || "",
  };

  const toRun = [];
  if (shouldRunSetup(config.verify.setup, meta.worktreeDir, meta.plan.baseSha)) {
    toRun.push({
      name: "setup",
      run: config.verify.setup.run,
      env: config.verify.setup.env || {},
      idleTimeoutSec: config.verify.setup.idleTimeoutSec ?? null,
      maxStepTimeoutSec: config.verify.setup.maxStepTimeoutSec ?? null,
    });
  }
  for (const cmd of config.verify.commands) {
    toRun.push(cmd);
  }

  const combinedLogPath = path.join(meta.sessionDir, `${logPrefix}.log`);
  fs.writeFileSync(combinedLogPath, "", "utf8");

  for (let i = 0; i < toRun.length; i += 1) {
    const step = toRun[i];
    const started = Date.now();
    const stepLogPath = path.join(
      meta.sessionDir,
      `${logPrefix}-${i + 1}-${sanitizeSlug(step.name)}.log`,
    );
    const idleTimeoutMs = resolveStepTimeoutMs(
      step.idleTimeoutSec,
      config.verify.idleTimeoutSec,
      DEFAULT_IDLE_TIMEOUT_MS,
    );
    const maxTimeoutMs = resolveStepTimeoutMs(
      step.maxStepTimeoutSec,
      config.verify.maxStepTimeoutSec,
      DEFAULT_MAX_STEP_TIMEOUT_MS,
    );

    const res = await execShellAsync(step.run, {
      cwd: meta.worktreeDir,
      env: { ...baseEnv, ...(step.env || {}) },
      allowFailure: true,
      logPath: stepLogPath,
      idleTimeoutMs,
      maxTimeoutMs,
    });
    const durationMs = Date.now() - started;
    const output = [res.stdout, res.stderr].filter(Boolean).join("\n");
    fs.appendFileSync(
      combinedLogPath,
      `\n=== [${step.name}] (${step.run}) exit=${res.status}${res.timedOut ? ` timedOut=${res.timeoutReason}` : ""} (${durationMs}ms) ===\n${output}\n`,
      "utf8",
    );

    const record = {
      name: step.name,
      run: step.run,
      ok: res.status === 0,
      exitCode: res.status,
      timedOut: Boolean(res.timedOut),
      timeoutReason: res.timeoutReason || null,
      durationMs,
      logPath: stepLogPath,
      tail: tailText(output, 60),
    };
    steps.push(record);

    if (!record.ok) {
      const reasonDetail = res.timedOut && res.timeoutMessage ? res.timeoutMessage : `exit ${res.status}`;
      return {
        ok: false,
        steps,
        failedStep: record,
        combinedLogPath,
        summary: `${step.name} failed (${reasonDetail})`,
      };
    }
  }

  const summary =
    steps.length === 0
      ? "no verify commands configured"
      : steps.map((s) => `${s.name} ok`).join(", ");

  return {
    ok: true,
    steps,
    failedStep: null,
    combinedLogPath,
    summary,
  };
}
