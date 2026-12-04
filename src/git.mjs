import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function execCmd(command, args = [], options = {}) {
  const res = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    input: options.input,
    encoding: "utf8",
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });

  if (res.error) {
    if (options.allowFailure) {
      return {
        status: 1,
        stdout: res.stdout ?? "",
        stderr: res.error.message,
        error: res.error,
      };
    }
    throw res.error;
  }

  const out = {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };

  if (out.status !== 0 && !options.allowFailure) {
    const detail = (out.stderr || out.stdout || `exit code ${out.status}`).trim();
    const err = new Error(`Command failed: ${command} ${args.join(" ")}\n${detail}`);
    err.result = out;
    throw err;
  }

  return out;
}

export function execShell(script, options = {}) {
  const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/bash";
  const runner = shell.endsWith("bash") || shell.endsWith("sh") || shell.endsWith("zsh") ? shell : "/bin/bash";
  return execCmd(runner, ["-lc", script], options);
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
