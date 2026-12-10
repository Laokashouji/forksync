import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_NETWORK_TIMEOUT_MS,
  ensureRemote,
  execShell,
  gitNetworkEnv,
  isAncestor,
  readFileAtRef,
  refExists,
  revParse,
  runGit,
} from "./git.mjs";
import { defaultStateRoot } from "./config.mjs";

export function parseSemver(raw) {
  const match = String(raw ?? "")
    .trim()
    .match(/^v?(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$/);
  if (!match?.groups) return null;
  return {
    major: Number.parseInt(match.groups.major, 10),
    minor: Number.parseInt(match.groups.minor, 10),
    patch: Number.parseInt(match.groups.patch, 10),
    version: `${Number.parseInt(match.groups.major, 10)}.${Number.parseInt(match.groups.minor, 10)}.${Number.parseInt(match.groups.patch, 10)}`,
  };
}

export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  return 0;
}

export function satisfiesBumpPolicy(candidate, current, bumpPolicy) {
  if (compareSemver(candidate, current) <= 0) return false;
  if (bumpPolicy === "patch") return true;
  if (bumpPolicy === "minor") {
    return candidate.major > current.major || candidate.minor > current.minor;
  }
  if (bumpPolicy === "major") {
    return candidate.major > current.major;
  }
  return false;
}

export function readVersionAtRef(repoDir, ref, versionFile) {
  if (!versionFile) return null;
  const content = readFileAtRef(repoDir, ref, versionFile);
  if (content === null) return null;
  if (versionFile.endsWith(".json")) {
    try {
      const parsed = JSON.parse(content);
      return parsed?.version ? String(parsed.version).trim() : null;
    } catch {
      return null;
    }
  }
  return content.trim().split(/\r?\n/)[0] || null;
}

export function matchReconcileCommit(commits, targetVersion, customPattern = null) {
  const escapedVersion = String(targetVersion).replaceAll(".", "\\.");
  const regex = customPattern
    ? new RegExp(
        customPattern.replaceAll("{version}", `${escapedVersion}(?=$|[^0-9A-Za-z.-])`),
        "i",
      )
    : null;
  const defaultVersionRe = new RegExp(`(?:^|[^0-9.])v?${escapedVersion}(?:$|[^0-9A-Za-z.-])`);

  for (const commit of commits) {
    const subject = String(commit.subject ?? "");
    if (regex) {
      if (regex.test(subject)) return commit;
      continue;
    }
    if (/\breconcile\b/i.test(subject) && defaultVersionRe.test(subject)) {
      return commit;
    }
  }
  return null;
}

function readRecentCommits(repoDir, ref, limit = 300) {
  const res = runGit(
    repoDir,
    ["log", `-${limit}`, "--format=%H%x09%s", ref],
    { allowFailure: true },
  );
  if (res.status !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      return {
        sha: tab === -1 ? line.trim() : line.slice(0, tab).trim(),
        subject: tab === -1 ? "" : line.slice(tab + 1).trim(),
      };
    });
}

function resolveBaseRef(repoDir, config) {
  const originBranch = `refs/remotes/${config.fork.originRemote}/${config.fork.branch}`;
  if (refExists(repoDir, originBranch)) {
    return `${config.fork.originRemote}/${config.fork.branch}`;
  }
  const localBranch = `refs/heads/${config.fork.branch}`;
  if (refExists(repoDir, localBranch)) {
    return config.fork.branch;
  }
  throw new Error(
    `Base branch "${config.fork.branch}" not found locally or on "${config.fork.originRemote}".`,
  );
}

function collectCommitSummary(repoDir, fromRef, toSha, limit = 40) {
  const countRes = runGit(repoDir, ["rev-list", "--count", `${fromRef}..${toSha}`], {
    allowFailure: true,
  });
  const commitCount = Number.parseInt(countRes.stdout.trim(), 10) || 0;
  const logRes = runGit(
    repoDir,
    ["log", "--oneline", `-${limit}`, `${fromRef}..${toSha}`],
    { allowFailure: true },
  );
  const upstreamCommits = logRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return { commitCount, upstreamCommits };
}

function resolveBranchStrategy(repoDir, config, options) {
  const { remote, branch, url, versionFile } = config.upstream;
  if (!options.noFetch) {
    ensureRemote(repoDir, remote, url);
    runGit(repoDir, ["fetch", "--quiet", remote, branch], {
      env: gitNetworkEnv(config.env),
      timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS,
    });
  }
  const upstreamRef = `${remote}/${branch}`;
  if (!refExists(repoDir, `refs/remotes/${upstreamRef}`)) {
    throw new Error(`Upstream ref "${upstreamRef}" does not exist.`);
  }
  const mergeSha = revParse(repoDir, upstreamRef);
  const targetVersion = readVersionAtRef(repoDir, mergeSha, versionFile) || mergeSha.slice(0, 9);
  return {
    needed: true,
    waiting: false,
    reason: "upstream-branch-ahead",
    targetTag: null,
    targetVersion,
    targetLabel: `${upstreamRef}@${mergeSha.slice(0, 9)}`,
    mergeSha,
    resolution: "upstream-branch",
    reconcileSubject: null,
    latestStableTag: null,
  };
}

function resolveSubtreeStrategy(repoDir, config, options) {
  const { url, branch, prefix, versionFile } = config.upstream;
  const splitRef = `refs/forksync/upstream-split/${config.name.replace(/[^A-Za-z0-9._-]/g, "_")}`;

  if (!options.noFetch) {
    if (!url) {
      throw new Error(`upstream.url is required for subtree strategy (${config.configPath}).`);
    }
    const cacheKey = crypto.createHash("sha256").update(`${url}#${branch}`).digest("hex").slice(0, 16);
    const cacheDir = path.join(defaultStateRoot(), "subtree-cache", cacheKey);
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });

    if (!fs.existsSync(path.join(cacheDir, ".git"))) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      runGit(path.dirname(cacheDir), ["clone", "--quiet", "--branch", branch, url, cacheDir], {
        env: gitNetworkEnv(config.env),
        timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS,
      });
    } else {
      runGit(cacheDir, ["fetch", "--quiet", "--prune", "origin", branch], {
        env: gitNetworkEnv(config.env),
        timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS,
      });
      runGit(cacheDir, ["checkout", "--quiet", "--force", "FETCH_HEAD"]);
    }

    const splitBranch = `forksync-split-${crypto.createHash("sha256").update(prefix).digest("hex").slice(0, 10)}`;
    runGit(cacheDir, ["branch", "-D", splitBranch], { allowFailure: true });
    runGit(cacheDir, ["subtree", "split", `--prefix=${prefix}`, "HEAD", "-b", splitBranch]);
    runGit(repoDir, ["fetch", "--quiet", "--force", cacheDir, `${splitBranch}:${splitRef}`]);
  }

  if (!refExists(repoDir, splitRef)) {
    throw new Error(`Subtree split ref "${splitRef}" does not exist. Run without --no-fetch.`);
  }
  const mergeSha = revParse(repoDir, splitRef);
  const targetVersion = readVersionAtRef(repoDir, mergeSha, versionFile) || mergeSha.slice(0, 9);
  return {
    needed: true,
    waiting: false,
    reason: "subtree-ahead",
    targetTag: null,
    targetVersion,
    targetLabel: `${targetVersion} (${mergeSha.slice(0, 7)})`,
    mergeSha,
    resolution: "subtree-split",
    reconcileSubject: null,
    latestStableTag: null,
  };
}

function listMatchingTags(repoDir, tagPattern) {
  const regex = new RegExp(tagPattern);
  const raw = runGit(repoDir, ["tag", "-l"]).stdout;
  const tags = [];
  for (const line of raw.split(/\r?\n/)) {
    const tag = line.trim();
    if (!tag) continue;
    const match = tag.match(regex);
    if (!match) continue;
    const major = Number.parseInt(match.groups?.major ?? match[1], 10);
    const minor = Number.parseInt(match.groups?.minor ?? match[2], 10);
    const patch = Number.parseInt(match.groups?.patch ?? match[3], 10);
    if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) continue;
    tags.push({
      tag,
      major,
      minor,
      patch,
      version: `${major}.${minor}.${patch}`,
    });
  }
  tags.sort((a, b) => compareSemver(b, a));
  return tags;
}

function resolveSemverTagStrategy(repoDir, config, baseVersion, options) {
  const { remote, branch, url, tagPattern, bumpPolicy, reconcile } = config.upstream;
  if (!options.noFetch) {
    ensureRemote(repoDir, remote, url);
    runGit(repoDir, ["fetch", "--quiet", "--tags", remote, branch], {
      env: gitNetworkEnv(config.env),
      timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS,
    });
  }

  const upstreamMainRef = `${remote}/${branch}`;
  if (!refExists(repoDir, `refs/remotes/${upstreamMainRef}`)) {
    throw new Error(`Upstream ref "${upstreamMainRef}" does not exist.`);
  }

  const tags = listMatchingTags(repoDir, tagPattern);
  const latestStable = tags[0] ?? null;

  const explicit = options.target ? String(options.target).trim() : "";
  if (explicit === "main" || explicit === upstreamMainRef) {
    const mainSha = revParse(repoDir, upstreamMainRef);
    const ver = readVersionAtRef(repoDir, mainSha, config.upstream.versionFile) || mainSha.slice(0, 9);
    return {
      needed: true,
      waiting: false,
      reason: "explicit-main",
      targetTag: null,
      targetVersion: ver,
      targetLabel: upstreamMainRef,
      mergeSha: mainSha,
      resolution: "upstream-main",
      reconcileSubject: null,
      latestStableTag: latestStable?.tag ?? null,
    };
  }

  let selected = null;
  let reason = "";
  if (explicit) {
    const normalized = explicit.startsWith("v") ? explicit : `v${explicit}`;
    selected = tags.find((item) => item.tag === explicit || item.tag === normalized) ?? null;
    if (!selected) {
      throw new Error(`Explicit target tag "${explicit}" was not found in fetched tags.`);
    }
    reason = "explicit-tag";
  } else {
    if (!latestStable) {
      return {
        needed: false,
        waiting: false,
        reason: "no-matching-tags",
        targetTag: null,
        targetVersion: null,
        targetLabel: null,
        mergeSha: null,
        resolution: null,
        reconcileSubject: null,
        latestStableTag: null,
      };
    }
    const currentParsed = parseSemver(baseVersion);
    if (!currentParsed) {
      throw new Error(
        `Cannot parse semver base version "${baseVersion}" from ${config.upstream.versionFile}.`,
      );
    }
    const qualifies = satisfiesBumpPolicy(latestStable, currentParsed, bumpPolicy);
    if (!qualifies && !options.force) {
      return {
        needed: false,
        waiting: false,
        reason: `below-bump-policy(${bumpPolicy})`,
        targetTag: null,
        targetVersion: null,
        targetLabel: null,
        mergeSha: null,
        resolution: null,
        reconcileSubject: null,
        latestStableTag: latestStable.tag,
      };
    }
    selected = latestStable;
    reason = qualifies ? `new-${bumpPolicy}-release` : "forced-latest-tag";
  }

  const tagSha = revParse(repoDir, `refs/tags/${selected.tag}`);
  if (!reconcile.enabled || isAncestor(repoDir, tagSha, upstreamMainRef)) {
    return {
      needed: true,
      waiting: false,
      reason,
      targetTag: selected.tag,
      targetVersion: selected.version,
      targetLabel: selected.tag,
      mergeSha: tagSha,
      resolution: reconcile.enabled ? "tag-on-main" : "tag",
      reconcileSubject: null,
      latestStableTag: latestStable?.tag ?? selected.tag,
    };
  }

  const recentCommits = readRecentCommits(repoDir, upstreamMainRef, reconcile.scanLimit);
  const reconcileCommit = matchReconcileCommit(recentCommits, selected.version, reconcile.pattern);
  if (reconcileCommit) {
    return {
      needed: true,
      waiting: false,
      reason,
      targetTag: selected.tag,
      targetVersion: selected.version,
      targetLabel: selected.tag,
      mergeSha: reconcileCommit.sha,
      resolution: "reconcile-commit",
      reconcileSubject: reconcileCommit.subject,
      latestStableTag: latestStable?.tag ?? selected.tag,
    };
  }

  if (options.allowTagFallback || reconcile.allowTagFallback) {
    return {
      needed: true,
      waiting: false,
      reason,
      targetTag: selected.tag,
      targetVersion: selected.version,
      targetLabel: selected.tag,
      mergeSha: tagSha,
      resolution: "tag-fallback",
      reconcileSubject: null,
      latestStableTag: latestStable?.tag ?? selected.tag,
    };
  }

  return {
    needed: false,
    waiting: true,
    reason: "waiting-for-reconcile",
    targetTag: selected.tag,
    targetVersion: selected.version,
    targetLabel: selected.tag,
    mergeSha: null,
    resolution: "waiting-for-reconcile",
    reconcileSubject: null,
    latestStableTag: latestStable?.tag ?? selected.tag,
  };
}

function resolveCustomStrategy(repoDir, config, options) {
  const res = execShell(config.upstream.resolveCommand, {
    cwd: repoDir,
    env: {
      ...config.env,
      FORKSYNC_REPO_DIR: repoDir,
      FORKSYNC_REPO_NAME: config.name,
      FORKSYNC_NO_FETCH: options.noFetch ? "1" : "0",
      FORKSYNC_TARGET: options.target ? String(options.target) : "",
    },
  });
  let parsed;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch (err) {
    throw new Error(
      `upstream.resolveCommand must emit valid JSON on stdout: ${err.message}\nOutput:\n${res.stdout}`,
    );
  }
  const mergeSha = parsed.sha || parsed.mergeSha || null;
  const targetVersion = parsed.version || parsed.targetVersion || (mergeSha ? mergeSha.slice(0, 9) : null);
  return {
    needed: parsed.needed !== false && Boolean(mergeSha),
    waiting: Boolean(parsed.waiting),
    reason: String(parsed.reason || (mergeSha ? "custom-resolved" : "custom-no-change")),
    targetTag: parsed.tag || null,
    targetVersion,
    targetLabel: parsed.label || parsed.tag || targetVersion || "upstream",
    mergeSha,
    resolution: String(parsed.resolution || "custom"),
    reconcileSubject: parsed.reconcileSubject || null,
    latestStableTag: parsed.latestStableTag || parsed.tag || null,
  };
}

export function resolveSyncPlan(config, options = {}) {
  const repoDir = config.repoDir;
  if (!options.noFetch) {
    const fetchOrigin = [config.fork.branch];
    if (config.fork.mirrorUpstreamBranch) fetchOrigin.push(config.fork.mirrorUpstreamBranch);
    runGit(repoDir, ["fetch", "--quiet", config.fork.originRemote, ...fetchOrigin], {
      allowFailure: true,
      env: gitNetworkEnv(config.env),
      timeoutMs: DEFAULT_NETWORK_TIMEOUT_MS,
    });
  }

  const baseRef = resolveBaseRef(repoDir, config);
  const baseSha = revParse(repoDir, baseRef);
  const baseVersion =
    readVersionAtRef(repoDir, baseSha, config.upstream.versionFile) || baseSha.slice(0, 9);

  let resolved;
  switch (config.upstream.strategy) {
    case "branch":
      resolved = resolveBranchStrategy(repoDir, config, options);
      break;
    case "subtree":
      resolved = resolveSubtreeStrategy(repoDir, config, options);
      break;
    case "semver-tag":
      resolved = resolveSemverTagStrategy(repoDir, config, baseVersion, options);
      break;
    case "custom":
      resolved = resolveCustomStrategy(repoDir, config, options);
      break;
    default:
      throw new Error(`Unsupported strategy: ${config.upstream.strategy}`);
  }

  const alreadyMerged = Boolean(resolved.mergeSha && isAncestor(repoDir, resolved.mergeSha, baseSha));
  const needed = Boolean(resolved.needed && !alreadyMerged);
  const reason = alreadyMerged ? "already-merged" : resolved.reason;

  let commitCount = 0;
  let upstreamCommits = [];
  if (resolved.mergeSha && !alreadyMerged) {
    const mirrorRef = config.fork.mirrorUpstreamBranch
      ? `${config.fork.originRemote}/${config.fork.mirrorUpstreamBranch}`
      : null;
    const diffFrom =
      mirrorRef && refExists(repoDir, `refs/remotes/${mirrorRef}`) ? mirrorRef : baseSha;
    const summary = collectCommitSummary(repoDir, diffFrom, resolved.mergeSha);
    commitCount = summary.commitCount;
    upstreamCommits = summary.upstreamCommits;
  }

  return {
    repoName: config.name,
    repoDir,
    strategy: config.upstream.strategy,
    needed,
    alreadyMerged,
    waiting: Boolean(resolved.waiting),
    reason,
    baseRef,
    baseSha,
    baseVersion,
    targetTag: resolved.targetTag,
    targetVersion: resolved.targetVersion,
    targetLabel: resolved.targetLabel,
    mergeSha: resolved.mergeSha,
    resolution: resolved.resolution,
    reconcileSubject: resolved.reconcileSubject,
    latestStableTag: resolved.latestStableTag,
    commitCount,
    upstreamCommits,
  };
}
