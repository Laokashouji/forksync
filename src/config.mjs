import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseGitHubSlugFromUrl, runGit } from "./git.mjs";
import { parseYaml } from "./yaml.mjs";

export const REPO_CONFIG_CANDIDATES = [
  ".forksync.yaml",
  ".forksync.yml",
  ".forksync.json",
  "forksync.yaml",
  "forksync.yml",
  "forksync.json",
];

const VALID_STRATEGIES = new Set(["branch", "subtree", "semver-tag", "custom"]);
const VALID_BUMP_POLICIES = new Set(["major", "minor", "patch"]);
const VALID_PUBLISH_MODES = new Set(["direct-push", "pull-request", "tag-release", "release-hook"]);
const VALID_NOTIFIER_TYPES = new Set(["command", "webhook", "github-issue", "stdout"]);

export function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function defaultStateRoot() {
  return expandHome(process.env.FORKSYNC_STATE_DIR || "~/.local/state/forksync");
}

export function defaultRegistryPath() {
  if (process.env.FORKSYNC_REGISTRY) {
    return path.resolve(expandHome(process.env.FORKSYNC_REGISTRY));
  }
  const base = expandHome("~/.config/forksync");
  for (const name of ["registry.yaml", "registry.yml", "registry.json"]) {
    const candidate = path.join(base, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(base, "registry.yaml");
}

export function findRepoConfigPath(repoDir, explicitConfigPath = null) {
  if (explicitConfigPath) {
    const resolved = path.resolve(expandHome(explicitConfigPath));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return resolved;
  }
  for (const rel of REPO_CONFIG_CANDIDATES) {
    const full = path.join(repoDir, rel);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

export function readConfigFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  if (filePath.endsWith(".json")) {
    return JSON.parse(raw);
  }
  return parseYaml(raw);
}

function normalizeStringArray(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((item) => String(item));
  return [String(val)];
}

function parseOptionalNonNegSec(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

function normalizeVerifyCommands(rawList) {
  if (!rawList) return [];
  const items = Array.isArray(rawList) ? rawList : [rawList];
  return items.map((entry, idx) => {
    if (typeof entry === "string") {
      return { name: `check-${idx + 1}`, run: entry, env: {}, idleTimeoutSec: null, maxStepTimeoutSec: null };
    }
    if (!entry || typeof entry !== "object" || !entry.run) {
      throw new Error(`Invalid verify.commands[${idx}]: expected string or { name?, run, env? }`);
    }
    return {
      name: String(entry.name || `check-${idx + 1}`),
      run: String(entry.run),
      env: entry.env && typeof entry.env === "object" ? entry.env : {},
      idleTimeoutSec: parseOptionalNonNegSec(entry.idleTimeoutSec, null),
      maxStepTimeoutSec: parseOptionalNonNegSec(entry.maxStepTimeoutSec, null),
    };
  });
}

function normalizeNotifiers(rawList) {
  if (!rawList) return [];
  const items = Array.isArray(rawList) ? rawList : [rawList];
  return items.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || !entry.type) {
      throw new Error(`Invalid notifiers[${idx}]: missing "type"`);
    }
    if (!VALID_NOTIFIER_TYPES.has(entry.type)) {
      throw new Error(
        `Invalid notifiers[${idx}].type "${entry.type}": expected one of ${[...VALID_NOTIFIER_TYPES].join(", ")}`,
      );
    }
    return { ...entry };
  });
}

function inferRepoSlug(repoDir, originRemote) {
  const urlRes = runGit(repoDir, ["remote", "get-url", originRemote], { allowFailure: true });
  if (urlRes.status === 0) {
    return parseGitHubSlugFromUrl(urlRes.stdout.trim());
  }
  return null;
}

export function loadRepoConfig(repoDir, options = {}) {
  const absRepoDir = path.resolve(expandHome(repoDir));
  const configPath = findRepoConfigPath(absRepoDir, options.configPath || null);
  if (!configPath) {
    throw new Error(
      `No forksync config found in ${absRepoDir} (expected one of: ${REPO_CONFIG_CANDIDATES.join(", ")})`,
    );
  }

  const raw = readConfigFile(configPath);
  if (!raw || typeof raw !== "object") {
    throw new Error(`Invalid config in ${configPath}: expected a mapping object.`);
  }

  const upstream = raw.upstream ?? {};
  const strategy = String(upstream.strategy ?? "branch");
  if (!VALID_STRATEGIES.has(strategy)) {
    throw new Error(
      `Invalid upstream.strategy "${strategy}" in ${configPath}: expected one of ${[...VALID_STRATEGIES].join(", ")}`,
    );
  }
  if (strategy === "subtree" && !upstream.prefix) {
    throw new Error(`upstream.prefix is required when upstream.strategy is "subtree" (${configPath})`);
  }
  if (strategy === "custom" && !upstream.resolveCommand) {
    throw new Error(
      `upstream.resolveCommand is required when upstream.strategy is "custom" (${configPath})`,
    );
  }

  const bumpPolicy = String(upstream.bumpPolicy ?? "minor");
  if (!VALID_BUMP_POLICIES.has(bumpPolicy)) {
    throw new Error(
      `Invalid upstream.bumpPolicy "${bumpPolicy}" in ${configPath}: expected major, minor, or patch`,
    );
  }

  const fork = raw.fork ?? {};
  const originRemote = String(fork.originRemote ?? "origin");
  const baseBranch = String(fork.branch ?? fork.baseBranch ?? "main");

  const publish = raw.publish ?? {};
  const publishMode = String(publish.mode ?? "direct-push");
  if (!VALID_PUBLISH_MODES.has(publishMode)) {
    throw new Error(
      `Invalid publish.mode "${publishMode}" in ${configPath}: expected one of ${[...VALID_PUBLISH_MODES].join(", ")}`,
    );
  }
  if (publishMode === "release-hook" && !publish.releaseCommand) {
    throw new Error(
      `publish.releaseCommand is required when publish.mode is "release-hook" (${configPath})`,
    );
  }

  const verify = raw.verify ?? {};
  const setupRaw = verify.setup;
  let setup = null;
  if (typeof setupRaw === "string" && setupRaw.trim()) {
    setup = {
      run: setupRaw.trim(),
      when: "always",
      watchFiles: [],
      missingPath: null,
      env: {},
      idleTimeoutSec: null,
      maxStepTimeoutSec: null,
    };
  } else if (setupRaw && typeof setupRaw === "object" && setupRaw.run) {
    setup = {
      run: String(setupRaw.run),
      when: String(setupRaw.when ?? "always"),
      watchFiles: normalizeStringArray(setupRaw.watchFiles),
      missingPath: setupRaw.missingPath ? String(setupRaw.missingPath) : null,
      env: setupRaw.env && typeof setupRaw.env === "object" ? setupRaw.env : {},
      idleTimeoutSec: parseOptionalNonNegSec(setupRaw.idleTimeoutSec, null),
      maxStepTimeoutSec: parseOptionalNonNegSec(setupRaw.maxStepTimeoutSec, null),
    };
  }

  const reconcileRaw = upstream.reconcile;
  let reconcile = { enabled: false, pattern: null, scanLimit: 300, allowTagFallback: false };
  if (reconcileRaw === true) {
    reconcile.enabled = true;
  } else if (reconcileRaw && typeof reconcileRaw === "object") {
    reconcile = {
      enabled: reconcileRaw.enabled !== false,
      pattern: reconcileRaw.pattern ? String(reconcileRaw.pattern) : null,
      scanLimit: Number.isInteger(reconcileRaw.scanLimit) ? reconcileRaw.scanLimit : 300,
      allowTagFallback: Boolean(reconcileRaw.allowTagFallback),
    };
  }

  const name = String(raw.name ?? path.basename(absRepoDir));
  const githubRepo = fork.githubRepo
    ? String(fork.githubRepo)
    : inferRepoSlug(absRepoDir, originRemote);

  return {
    version: raw.version ?? 1,
    name,
    repoDir: absRepoDir,
    configPath,
    env: raw.env && typeof raw.env === "object" ? raw.env : {},
    upstream: {
      url: upstream.url ? String(upstream.url) : null,
      remote: String(upstream.remote ?? "upstream"),
      branch: String(upstream.branch ?? "main"),
      strategy,
      prefix: upstream.prefix ? String(upstream.prefix) : null,
      tagPattern: String(upstream.tagPattern ?? "^v(?<major>\\d+)\\.(?<minor>\\d+)\\.(?<patch>\\d+)$"),
      bumpPolicy,
      versionFile: String(upstream.versionFile ?? "package.json"),
      reconcile,
      resolveCommand: upstream.resolveCommand ? String(upstream.resolveCommand) : null,
    },
    fork: {
      originRemote,
      branch: baseBranch,
      mirrorUpstreamBranch: fork.mirrorUpstreamBranch ? String(fork.mirrorUpstreamBranch) : null,
      githubRepo,
      invariantsDoc: fork.invariantsDoc ? String(fork.invariantsDoc) : "FORK.md",
      commitMessage: String(fork.commitMessage ?? "merge(sync): sync upstream {target}"),
      adaptCommitMessage: String(fork.adaptCommitMessage ?? "fix(sync): adapt upstream {target}"),
    },
    verify: {
      setup,
      commands: normalizeVerifyCommands(verify.commands),
      idleTimeoutSec: parseOptionalNonNegSec(verify.idleTimeoutSec, 300),
      maxStepTimeoutSec: parseOptionalNonNegSec(verify.maxStepTimeoutSec, 2700),
    },
    publish: {
      mode: publishMode,
      pushBranchBeforeReleaseHook: publish.pushBranchBeforeReleaseHook !== false,
      releaseCommand: publish.releaseCommand ? String(publish.releaseCommand) : null,
      prePublishCommand: publish.prePublishCommand ? String(publish.prePublishCommand) : null,
      preCheckCommand: publish.preCheckCommand ? String(publish.preCheckCommand) : null,
      readbackCommand: publish.readbackCommand ? String(publish.readbackCommand) : null,
      tagTemplate: String(publish.tagTemplate ?? "fork-v{version}"),
      tagMessage: String(publish.tagMessage ?? "Sync upstream {target}"),
      prBranchTemplate: String(publish.prBranchTemplate ?? "chore/sync-upstream-{targetSlug}"),
      prTitleTemplate: String(publish.prTitleTemplate ?? "chore(sync): merge upstream {target}"),
      closeFailureIssueLabels: normalizeStringArray(publish.closeFailureIssueLabels),
      requireAiBeforePublish: Boolean(publish.requireAiBeforePublish),
    },
    ai: {
      rules: normalizeStringArray(raw.ai?.rules),
      instructions: raw.ai?.instructions ? String(raw.ai.instructions) : "",
    },
    escalator: raw.escalator ?? null,
    notifiers: normalizeNotifiers(raw.notifiers),
  };
}

export function loadRegistry(explicitRegistryPath = null) {
  const regPath = explicitRegistryPath
    ? path.resolve(expandHome(explicitRegistryPath))
    : defaultRegistryPath();
  if (!fs.existsSync(regPath)) {
    throw new Error(`Registry file not found: ${regPath}`);
  }
  const raw = readConfigFile(regPath);
  if (!raw || typeof raw !== "object") {
    throw new Error(`Invalid registry file: ${regPath}`);
  }

  const reposRaw = Array.isArray(raw.repos) ? raw.repos : [];
  const repos = reposRaw.map((entry, idx) => {
    if (typeof entry === "string") {
      return { path: path.resolve(expandHome(entry)), enabled: true };
    }
    if (!entry || typeof entry !== "object" || !entry.path) {
      throw new Error(`Invalid registry repos[${idx}]: missing "path"`);
    }
    return {
      name: entry.name ? String(entry.name) : null,
      path: path.resolve(expandHome(entry.path)),
      configPath: entry.configPath ? path.resolve(expandHome(entry.configPath)) : null,
      enabled: entry.enabled !== false,
      escalator: entry.escalator ?? null,
      notifiers: entry.notifiers ? normalizeNotifiers(entry.notifiers) : null,
      env: entry.env && typeof entry.env === "object" ? entry.env : null,
    };
  });

  return {
    path: regPath,
    env: raw.env && typeof raw.env === "object" ? raw.env : {},
    escalator: raw.escalator ?? null,
    notifiers: normalizeNotifiers(raw.notifiers),
    repos,
  };
}

export function mergeRuntimeDefaults(repoConfig, registry = null, entry = null) {
  const mergedEnv = {
    ...(registry?.env ?? {}),
    ...(repoConfig.env ?? {}),
    ...(entry?.env ?? {}),
  };
  const escalator = entry?.escalator ?? repoConfig.escalator ?? registry?.escalator ?? null;
  const notifiers = [
    ...(repoConfig.notifiers ?? []),
    ...(entry?.notifiers ?? []),
    ...(registry?.notifiers ?? []),
  ];
  return {
    ...repoConfig,
    env: mergedEnv,
    escalator,
    notifiers,
  };
}
