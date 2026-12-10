import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { readProcessGroupCpuMs, registerCleanup, terminateProcessGroup } from "./runtime.mjs";

export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_STEP_TIMEOUT_MS = 45 * 60 * 1000;
export const DEFAULT_NETWORK_TIMEOUT_MS = 10 * 60 * 1000;

function resolveShellBinary() {
  const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/bash";
  return shell.endsWith("bash") || shell.endsWith("sh") || shell.endsWith("zsh") ? shell : "/bin/bash";
}

function appendBounded(current, chunk, maxBytes) {
  if (!chunk) return current;
  const next = current + chunk;
  if (maxBytes > 0 && next.length > maxBytes) {
    return next.slice(next.length - maxBytes);
  }
  return next;
}

export function gitNetworkEnv(baseEnv = {}) {
  const merged = { ...baseEnv };
  if (merged.GIT_HTTP_LOW_SPEED_LIMIT == null && process.env.GIT_HTTP_LOW_SPEED_LIMIT == null) {
    merged.GIT_HTTP_LOW_SPEED_LIMIT = "1000";
  }
  if (merged.GIT_HTTP_LOW_SPEED_TIME == null && process.env.GIT_HTTP_LOW_SPEED_TIME == null) {
    merged.GIT_HTTP_LOW_SPEED_TIME = "120";
  }
  if (merged.GIT_TERMINAL_PROMPT == null && process.env.GIT_TERMINAL_PROMPT == null) {
    merged.GIT_TERMINAL_PROMPT = "0";
  }
  return merged;
}

export function execCmd(command, args = [], options = {}) {
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : undefined;
  const res = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    input: options.input,
    encoding: "utf8",
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    ...(timeoutMs ? { timeout: timeoutMs, killSignal: "SIGTERM" } : {}),
  });

  if (res.error) {
    const timedOut = res.error.code === "ETIMEDOUT";
    const errMsg = timedOut
      ? `Command timed out after ${Math.round(timeoutMs / 1000)}s: ${command} ${args.join(" ")}`
      : res.error.message;
    if (options.allowFailure) {
      return {
        status: timedOut ? 124 : 1,
        stdout: res.stdout ?? "",
        stderr: [res.stderr, errMsg].filter(Boolean).join("\n"),
        error: res.error,
        timedOut,
      };
    }
    throw timedOut ? new Error(errMsg) : res.error;
  }

  const out = {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    timedOut: false,
  };

  if (out.status !== 0 && !options.allowFailure) {
    const detail = (out.stderr || out.stdout || `exit code ${out.status}`).trim();
    const err = new Error(`Command failed: ${command} ${args.join(" ")}\n${detail}`);
    err.result = out;
    throw err;
  }

  return out;
}

/**
 * Event-driven async command execution with streaming log output and
 * zero-polling Idle + CPU activity watchdog.
 *
 * - Resets idle timer whenever stdout/stderr emits data (zero overhead while active).
 * - Only when completely silent for `idleTimeoutMs` does it sample process-group CPU
 *   over `cpuProbeMs`: if CPU is still advancing (e.g. silent `tsc` or `npm ci`),
 *   it renews the idle window; if neither output nor CPU advances, it terminates
 *   the entire process group cleanly.
 */
export function execCmdAsync(command, args = [], options = {}) {
  const idleTimeoutMs =
    options.idleTimeoutMs === 0 || options.idleTimeoutMs === null
      ? 0
      : Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
        ? options.idleTimeoutMs
        : DEFAULT_IDLE_TIMEOUT_MS;
  const maxTimeoutMs =
    Number.isFinite(options.maxTimeoutMs) && options.maxTimeoutMs > 0 ? options.maxTimeoutMs : 0;
  const cpuProbeMs =
    Number.isFinite(options.cpuProbeMs) && options.cpuProbeMs > 0
      ? options.cpuProbeMs
      : Math.min(15_000, Math.max(1_000, Math.floor(idleTimeoutMs / 10) || 1_000));
  const cpuMinDeltaMs =
    Number.isFinite(options.cpuMinDeltaMs) && options.cpuMinDeltaMs >= 0 ? options.cpuMinDeltaMs : 50;
  const killGraceMs =
    Number.isFinite(options.killGraceMs) && options.killGraceMs > 0 ? options.killGraceMs : 5_000;
  const maxBuffer =
    Number.isFinite(options.maxBuffer) && options.maxBuffer > 0 ? options.maxBuffer : 4 * 1024 * 1024;
  const sampleCpu =
    typeof options.sampleCpuMs === "function" ? options.sampleCpuMs : readProcessGroupCpuMs;

  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      detached: useProcessGroup,
    });

    const logStream = options.logPath ? fs.createWriteStream(options.logPath, { flags: "w" }) : null;
    logStream?.on("error", () => {});
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timeoutReason = null;
    let timeoutMessage = "";
    let cpuRenewals = 0;

    let idleTimer = null;
    let maxTimer = null;
    let killTimer = null;
    let probingCpu = false;
    let cpuBaselineMs = null;

    const clearTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const killTree = () => {
      if (!child.pid) return;
      terminateProcessGroup(child.pid, "SIGTERM");
      killTimer = setTimeout(() => {
        terminateProcessGroup(child.pid, "SIGKILL");
      }, killGraceMs);
      killTimer.unref?.();
    };

    const unregisterCleanup = registerCleanup(() => {
      clearTimers();
      if (child.pid) {
        terminateProcessGroup(child.pid, "SIGTERM");
      }
    });

    const abortForTimeout = (reason, message) => {
      if (settled || timedOut) return;
      timedOut = true;
      timeoutReason = reason;
      timeoutMessage = message;
      clearTimers();
      killTree();
    };

    const scheduleIdleTimer = (delayMs) => {
      if (idleTimer) clearTimeout(idleTimer);
      if (delayMs <= 0) return;
      idleTimer = setTimeout(onIdleElapsed, delayMs);
    };

    const onIdleElapsed = () => {
      if (settled || timedOut) return;
      if (!probingCpu) {
        const baseline = sampleCpu(child.pid);
        if (baseline === null) {
          abortForTimeout(
            "idle",
            `idle timeout after ${Math.round(idleTimeoutMs / 1000)}s without output`,
          );
          return;
        }
        probingCpu = true;
        cpuBaselineMs = baseline;
        scheduleIdleTimer(cpuProbeMs);
        return;
      }

      const currentCpu = sampleCpu(child.pid);
      if (
        currentCpu !== null &&
        cpuBaselineMs !== null &&
        currentCpu - cpuBaselineMs >= cpuMinDeltaMs
      ) {
        // Silent but actively consuming CPU (e.g. compiling / extracting); renew idle window.
        cpuRenewals += 1;
        probingCpu = false;
        cpuBaselineMs = null;
        scheduleIdleTimer(idleTimeoutMs);
        return;
      }

      abortForTimeout(
        "idle",
        `idle timeout after ${Math.round((idleTimeoutMs + cpuProbeMs) / 1000)}s without output or CPU activity`,
      );
    };

    const onOutputActivity = () => {
      if (!idleTimeoutMs || settled || timedOut) return;
      probingCpu = false;
      cpuBaselineMs = null;
      scheduleIdleTimer(idleTimeoutMs);
    };

    if (idleTimeoutMs > 0) {
      scheduleIdleTimer(idleTimeoutMs);
    }
    if (maxTimeoutMs > 0) {
      maxTimer = setTimeout(() => {
        abortForTimeout(
          "max",
          `step exceeded hard limit of ${Math.round(maxTimeoutMs / 1000)}s`,
        );
      }, maxTimeoutMs);
    }

    child.stdout?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdout = appendBounded(stdout, text, maxBuffer);
      logStream?.write(chunk);
      onOutputActivity();
    });

    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderr = appendBounded(stderr, text, maxBuffer);
      logStream?.write(chunk);
      onOutputActivity();
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }

    const finalize = (err, code, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      unregisterCleanup();

      const finish = () => {
        if (err) {
          if (options.allowFailure) {
            resolve({
              status: 1,
              stdout,
              stderr: [stderr, err.message].filter(Boolean).join("\n"),
              error: err,
              timedOut: false,
              timeoutReason: null,
              timeoutMessage: "",
              cpuRenewals,
            });
            return;
          }
          reject(err);
          return;
        }

        const exitStatus = timedOut ? 124 : (code ?? (signal ? 1 : 0));
        const finalStderr = timedOut
          ? [stderr, `[forksync] Process terminated: ${timeoutMessage}`].filter(Boolean).join("\n")
          : stderr;
        const out = {
          status: exitStatus,
          stdout,
          stderr: finalStderr,
          timedOut,
          timeoutReason,
          timeoutMessage,
          cpuRenewals,
        };

        if (out.status !== 0 && !options.allowFailure) {
          const detail = (out.stderr || out.stdout || `exit code ${out.status}`).trim();
          const failErr = new Error(`Command failed: ${command} ${args.join(" ")}\n${detail}`);
          failErr.result = out;
          reject(failErr);
          return;
        }
        resolve(out);
      };

      if (logStream) {
        if (timedOut && timeoutMessage) {
          logStream.write(`\n[forksync] Process terminated: ${timeoutMessage}\n`);
        }
        logStream.end(finish);
      } else {
        finish();
      }
    };

    child.on("error", (err) => finalize(err, 1, null));
    child.on("close", (code, signal) => finalize(null, code, signal));
  });
}

export function execShell(script, options = {}) {
  return execCmd(resolveShellBinary(), ["-lc", script], options);
}

export function execShellAsync(script, options = {}) {
  return execCmdAsync(resolveShellBinary(), ["-lc", script], options);
}

export function runGit(repoDir, args, options = {}) {
  return execCmd("git", ["-C", repoDir, ...args], options);
}

export function commandExists(cmd) {
  const res = execCmd("which", [cmd], { allowFailure: true });
  return res.status === 0 && res.stdout.trim().length > 0;
}

export function refExists(repoDir, ref) {
  return runGit(repoDir, ["rev-parse", "--verify", "--quiet", ref], { allowFailure: true }).status === 0;
}

export function revParse(repoDir, ref) {
  return runGit(repoDir, ["rev-parse", `${ref}^{commit}`]).stdout.trim();
}

export function isAncestor(repoDir, ancestorRef, descendantRef) {
  return (
    runGit(repoDir, ["merge-base", "--is-ancestor", ancestorRef, descendantRef], {
      allowFailure: true,
    }).status === 0
  );
}

export function hasColocatedJj(repoDir) {
  return fs.existsSync(path.join(repoDir, ".jj")) && commandExists("jj");
}

export function ensureRemote(repoDir, remoteName, remoteUrl) {
  const existing = runGit(repoDir, ["remote", "get-url", remoteName], { allowFailure: true });
  if (existing.status === 0) {
    return existing.stdout.trim();
  }
  if (!remoteUrl) {
    throw new Error(`Git remote "${remoteName}" does not exist and no URL was configured.`);
  }
  runGit(repoDir, ["remote", "add", remoteName, remoteUrl]);
  return remoteUrl;
}

export function listConflictedFiles(repoDir) {
  const res = runGit(repoDir, ["diff", "--name-only", "--diff-filter=U"], { allowFailure: true });
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function hasMergeHead(repoDir) {
  const gitPath = runGit(repoDir, ["rev-parse", "--git-path", "MERGE_HEAD"]).stdout.trim();
  const fullPath = path.isAbsolute(gitPath) ? gitPath : path.resolve(repoDir, gitPath);
  return fs.existsSync(fullPath);
}

export function readFileAtRef(repoDir, ref, filePath) {
  const res = runGit(repoDir, ["show", `${ref}:${filePath}`], { allowFailure: true });
  if (res.status !== 0) return null;
  return res.stdout;
}

export function listChangedFilesBetween(repoDir, fromRef, toRef) {
  const res = runGit(repoDir, ["diff", "--name-only", `${fromRef}..${toRef}`], { allowFailure: true });
  if (res.status !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseGitHubSlugFromUrl(rawUrl) {
  const url = String(rawUrl ?? "").trim();
  if (!url) return null;
  const httpsMatch = url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i);
  return httpsMatch ? httpsMatch[1] : null;
}

export function readRemoteRefSha(repoDir, remote, refName) {
  const res = runGit(repoDir, ["ls-remote", remote, refName], { allowFailure: true });
  if (res.status !== 0) return null;
  const line = res.stdout.trim().split(/\r?\n/)[0];
  if (!line) return null;
  return line.split(/\s+/)[0] || null;
}

export function safeFastForwardLocalRepo(repoDir, { originRemote, forkBranch, mirrorUpstreamBranch, upstreamSha }) {
  const result = {
    fetched: false,
    fastForwarded: false,
    jjSynced: false,
    skippedReason: null,
  };

  const fetchArgs = ["fetch", "--quiet", originRemote, forkBranch];
  if (mirrorUpstreamBranch) fetchArgs.push(mirrorUpstreamBranch);
  const fetched = runGit(repoDir, fetchArgs, { allowFailure: true });
  if (fetched.status !== 0) {
    result.skippedReason = "fetch-failed";
    return result;
  }
  result.fetched = true;

  if (mirrorUpstreamBranch && upstreamSha) {
    runGit(repoDir, ["branch", "-f", mirrorUpstreamBranch, upstreamSha], { allowFailure: true });
  }

  const remoteRef = `refs/remotes/${originRemote}/${forkBranch}`;
  if (!refExists(repoDir, remoteRef)) {
    result.skippedReason = "remote-ref-missing";
    return result;
  }
  const remoteSha = revParse(repoDir, remoteRef);

  if (hasColocatedJj(repoDir)) {
    // Only fast-forward the jj bookmark when local working copy is clean and local bookmark hasn't diverged.
    const jjImport = execCmd("jj", ["--repository", repoDir, "git", "import"], { allowFailure: true });
    if (jjImport.status === 0) {
      const localHasBranch = refExists(repoDir, `refs/heads/${forkBranch}`);
      const localSha = localHasBranch ? revParse(repoDir, `refs/heads/${forkBranch}`) : null;
      const canFastForward = !localSha || localSha === remoteSha || isAncestor(repoDir, localSha, remoteSha);
      if (canFastForward) {
        const moveRes = execCmd(
          "jj",
          ["--repository", repoDir, "bookmark", "set", forkBranch, "-r", `${forkBranch}@${originRemote}`],
          { allowFailure: true },
        );
        if (moveRes.status === 0) {
          // If working copy @ is an empty undescribed commit sitting directly on the previous bookmark SHA, advance @ too.
          if (localSha && localSha !== remoteSha) {
            const wcCheck = execCmd(
              "jj",
              [
                "--repository",
                repoDir,
                "log",
                "-r",
                "@",
                "--no-graph",
                "-T",
                'empty ++ "|" ++ description ++ "|" ++ parents.map(|p| p.commit_id()).join(",")',
              ],
              { allowFailure: true },
            );
            if (wcCheck.status === 0 && wcCheck.stdout.trim() === `true||${localSha}`) {
              execCmd("jj", ["--repository", repoDir, "new", forkBranch], { allowFailure: true });
            }
          }
          result.fastForwarded = true;
          result.jjSynced = true;
          return result;
        }
      } else {
        result.skippedReason = "local-branch-ahead-or-diverged";
        return result;
      }
    }
  }

  const curBranch = runGit(repoDir, ["symbolic-ref", "--short", "HEAD"], { allowFailure: true }).stdout.trim();
  const dirty = runGit(repoDir, ["status", "--porcelain"], { allowFailure: true }).stdout.trim();
  if (curBranch === forkBranch) {
    if (dirty) {
      result.skippedReason = "working-tree-dirty";
      return result;
    }
    const ff = runGit(repoDir, ["merge", "--ff-only", "--quiet", `${originRemote}/${forkBranch}`], {
      allowFailure: true,
    });
    if (ff.status === 0) {
      result.fastForwarded = true;
    } else {
      result.skippedReason = "local-branch-ahead-or-diverged";
    }
    return result;
  }

  // If checked out on another branch, fast-forward local ref only when it is strictly behind remote.
  if (refExists(repoDir, `refs/heads/${forkBranch}`)) {
    const localSha = revParse(repoDir, `refs/heads/${forkBranch}`);
    if (localSha === remoteSha) {
      result.fastForwarded = true;
    } else if (isAncestor(repoDir, localSha, remoteSha)) {
      const upd = runGit(repoDir, ["branch", "-f", forkBranch, remoteSha], { allowFailure: true });
      result.fastForwarded = upd.status === 0;
    } else {
      result.skippedReason = "local-branch-ahead-or-diverged";
    }
  } else {
    result.skippedReason = "not-on-fork-branch";
  }

  return result;
}
