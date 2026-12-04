import {
  EXIT_ERROR,
  EXIT_OK,
  checkRepo,
  failSession,
  getStatus,
  initRepoConfig,
  publishSession,
  runAll,
  runDoctor,
  runRepo,
} from "./engine.mjs";
import { startUiServer } from "./ui.mjs";

function printHelp() {
  const text = `forksync — Tool-agnostic upstream sync, AI conflict handoff & hard-gated release CLI

Usage:
  forksync check [options]                       Read-only check for upstream updates
  forksync run [options]                         Isolated merge + verify; auto-publish on clean or handoff/escalate on conflict
  forksync run-all [options]                     Run across all enabled repos in registry.yaml
  forksync publish <session> [--note <text>]     Hard-gated verify, commit, push/release, readback & notify
  forksync fail <session> --reason <text>        Archive failure log, clean worktree & send failure alert
  forksync status [options]                      Show active handoff sessions and last repo sync status
  forksync doctor [options]                      Check environment tools, config schema, and registry
  forksync init [options]                        Scaffold .forksync.yaml in a repository
  forksync ui [--port 4789] [--host 127.0.0.1]   Start built-in local web dashboard & config editor

Common Options:
  --repo <dir>                Target repository directory (default: current directory)
  --config <file>             Explicit path to .forksync.yaml
  --registry <file>           Explicit path to host registry.yaml
  --target <tag|main>         Override upstream target (semver-tag strategy)
  --no-fetch                  Skip fetching remotes before checking
  --force                     Ignore bumpPolicy threshold (semver-tag) or overwrite on init
  --allow-tag-fallback        Merge release tag directly if reconcile commit has not landed yet
  --dry-run                   Resolve and display plan without creating worktree or pushing
  --escalate                  Invoke configured AI escalator when conflict/verify-fail occurs
  --no-notify                 Skip sending notifications
  --note <text>               Conflict/adaptation summary (for publish)
  --reason <text>             Failure explanation (for fail)
  --keep-worktree             Keep session directory on fail for debugging
  --strategy <type>           Upstream strategy for init (branch | subtree | semver-tag)
  --publish-mode <mode>       Publish mode for init (direct-push | pull-request | release-hook)
  --json                      Output structured JSON
  -h, --help                  Show this help

Exit Codes:
  0  Success (no change, waiting, published cleanly, or escalated successfully)
  2  Needs AI intervention (STATUS=CONFLICT | VERIFY_FAILED | NEEDS_AI_PUBLISH when not escalated)
  1  Configuration, git, verification, or runtime error
`;
  process.stdout.write(text);
}

function parseArgs(argv) {
  const positional = [];
  const opts = {};
  const valueFlags = new Set([
    "--repo",
    "--config",
    "--registry",
    "--target",
    "--note",
    "--reason",
    "--strategy",
    "--publish-mode",
    "--upstream-url",
    "--branch",
    "--prefix",
    "--name",
    "--host",
    "--port",
    "--service-log",
  ]);
  const boolFlags = new Set([
    "--no-fetch",
    "--force",
    "--allow-tag-fallback",
    "--dry-run",
    "--escalate",
    "--no-notify",
    "--force-verify",
    "--keep-worktree",
    "--json",
    "-h",
    "--help",
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (boolFlags.has(token)) {
      const key = token.replace(/^-+/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      opts[key] = true;
      continue;
    }
    if (valueFlags.has(token)) {
      const val = argv[i + 1];
      if (val === undefined) throw new Error(`Missing value for ${token}`);
      const key = token.replace(/^-+/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      opts[key] = val;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}`);
    }
    positional.push(token);
  }
  return { command: positional[0] || "help", args: positional.slice(1), opts };
}

function printResultHuman(command, result) {
  if (command === "check") {
    const { plan } = result;
    const lines = [
      `Repo: ${plan.repoName} (${plan.strategy})`,
      `Base: ${plan.baseRef} (${plan.baseSha.slice(0, 9)}, version=${plan.baseVersion})`,
      `Status: ${plan.waiting ? "WAITING" : plan.needed ? "UPDATE_AVAILABLE" : "NO_CHANGE"} (${plan.reason})`,
    ];
    if (plan.latestStableTag) lines.push(`Latest stable tag: ${plan.latestStableTag}`);
    if (plan.targetLabel) {
      lines.push(
        `Target: ${plan.targetLabel} (${plan.mergeSha ? plan.mergeSha.slice(0, 9) : "pending"}, resolution=${plan.resolution})`,
      );
    }
    if (plan.needed) {
      lines.push(`Commits ahead: +${plan.commitCount}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (command === "run") {
    const lines = [
      `STATUS=${result.status}`,
      `REPO=${result.plan?.repoName || ""}`,
      `BASE_VERSION=${result.plan?.baseVersion || ""}`,
      `TARGET_VERSION=${result.plan?.targetVersion || ""}`,
    ];
    if (result.plan?.mergeSha) lines.push(`UPSTREAM_SHA=${result.plan.mergeSha}`);
    if (result.sessionId) lines.push(`SESSION_ID=${result.sessionId}`);
    if (result.worktreeDir) lines.push(`WORKTREE=${result.worktreeDir}`);
    if (result.handoffPath) lines.push(`HANDOFF=${result.handoffPath}`);
    if (result.conflictedFiles?.length) {
      lines.push(`CONFLICT_FILES=${result.conflictedFiles.join(" ")}`);
    }
    if (result.verifyResult && !result.verifyResult.ok) {
      lines.push(`FAILED_STEP=${result.verifyResult.failedStep?.name || ""}`);
      lines.push(`VERIFY_LOG=${result.verifyResult.failedStep?.logPath || ""}`);
    }
    if (result.publish?.headSha) lines.push(`HEAD_SHA=${result.publish.headSha}`);
    if (result.publish?.tag) lines.push(`TAG=${result.publish.tag}`);
    if (result.publish?.prUrl) lines.push(`PR_URL=${result.publish.prUrl}`);
    if (result.publish?.releaseUrl) lines.push(`RELEASE_URL=${result.publish.releaseUrl}`);
    if (result.escalation) {
      lines.push(`ESCALATION_OK=${result.escalation.ok}`);
      if (result.escalation.detail) lines.push(`ESCALATION_DETAIL=${result.escalation.detail}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (command === "run-all") {
    for (const r of result.results) {
      const ver = r.plan?.targetVersion ? ` (${r.plan.baseVersion} -> ${r.plan.targetVersion})` : "";
      const extra = r.error ? ` — ${r.error}` : r.sessionId ? ` [session=${r.sessionId}]` : "";
      process.stdout.write(`[${r.status}] ${r.name}${ver}${extra}\n`);
    }
    return;
  }

  if (command === "publish") {
    const lines = [
      `STATUS=${result.status}`,
      `SESSION_ID=${result.sessionId}`,
      `HEAD_SHA=${result.publish.headSha}`,
    ];
    if (result.publish.tag) lines.push(`TAG=${result.publish.tag}`);
    if (result.publish.prUrl) lines.push(`PR_URL=${result.publish.prUrl}`);
    if (result.publish.releaseUrl) lines.push(`RELEASE_URL=${result.publish.releaseUrl}`);
    lines.push(`VERIFY_SUMMARY=${result.publish.verifyResult.summary}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (command === "fail") {
    process.stdout.write(
      `STATUS=${result.status}\nSESSION_ID=${result.sessionId}\nREASON=${result.reason}\n`,
    );
    return;
  }

  if (command === "status") {
    process.stdout.write(`Active handoff sessions (${result.activeSessions.length}):\n`);
    for (const s of result.activeSessions) {
      process.stdout.write(
        `  - ${s.sessionId} [${s.status}] ${s.repoName} ${s.plan?.baseVersion} -> ${s.plan?.targetVersion}\n`,
      );
    }
    if (result.repos.length > 0) {
      process.stdout.write(`\nRegistered repos (${result.repos.length}):\n`);
      for (const r of result.repos) {
        const last = r.lastStatus
          ? `${r.lastStatus.status} (${r.lastStatus.recordedAt})`
          : "never run";
        process.stdout.write(`  - ${r.name} [${r.enabled ? "enabled" : "disabled"}]: ${last}\n`);
      }
    }
    return;
  }

  if (command === "doctor") {
    for (const c of result.checks) {
      const badge = c.ok ? "OK" : c.optional ? "SKIP" : "FAIL";
      process.stdout.write(`[${badge}] ${c.name}: ${c.detail}\n`);
    }
    return;
  }

  if (command === "init") {
    process.stdout.write(`Created ${result.path}\n`);
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  try {
    const { command, args, opts } = parseArgs(argv);
    if (opts.help || opts.h || command === "help") {
      printHelp();
      return EXIT_OK;
    }

    const repoDir = opts.repo || process.cwd();
    const common = {
      configPath: opts.config || null,
      registryPath: opts.registry || null,
      target: opts.target || null,
      noFetch: Boolean(opts.noFetch),
      force: Boolean(opts.force),
      allowTagFallback: Boolean(opts.allowTagFallback),
      dryRun: Boolean(opts.dryRun),
      escalate: Boolean(opts.escalate),
      noNotify: Boolean(opts.noNotify),
      forceVerify: Boolean(opts.forceVerify),
    };

    let result;
    let exitCode = EXIT_OK;

    switch (command) {
      case "check":
        result = checkRepo(repoDir, common);
        break;
      case "run":
        result = await runRepo(repoDir, common);
        exitCode = result.exitCode;
        break;
      case "run-all":
        result = await runAll(common);
        exitCode = result.exitCode;
        break;
      case "publish":
        if (!args[0]) throw new Error("Usage: forksync publish <session> [--note <text>]");
        result = await publishSession(args[0], { ...common, note: opts.note || "" });
        exitCode = result.exitCode;
        break;
      case "fail":
        if (!args[0]) throw new Error("Usage: forksync fail <session> --reason <text>");
        result = await failSession(args[0], {
          ...common,
          reason: opts.reason || args.slice(1).join(" ") || "",
          keepWorktree: Boolean(opts.keepWorktree),
        });
        exitCode = result.exitCode;
        break;
      case "status":
        result = getStatus(common);
        break;
      case "doctor":
        result = runDoctor({ ...common, repoDir: opts.repo || null });
        exitCode = result.ok ? EXIT_OK : EXIT_ERROR;
        break;
      case "init":
        result = initRepoConfig(repoDir, {
          force: Boolean(opts.force),
          strategy: opts.strategy,
          publishMode: opts.publishMode,
          upstreamUrl: opts.upstreamUrl,
          branch: opts.branch,
          prefix: opts.prefix,
          name: opts.name,
        });
        break;
      case "ui": {
        const ui = await startUiServer({
          host: opts.host || "127.0.0.1",
          port: opts.port !== undefined ? Number(opts.port) : 4789,
          registryPath: opts.registry || null,
          serviceLogPath: opts.serviceLog || null,
        });
        process.stdout.write(`forksync UI listening at ${ui.url}\n`);
        process.stdout.write(`Registry: ${ui.registryPath}\n`);
        process.stdout.write("Press Ctrl+C to stop.\n");
        await new Promise((resolve) => {
          const shutdown = () => {
            ui.server.close(() => resolve());
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return EXIT_OK;
      }
      default:
        throw new Error(`Unknown command: ${command} (run "forksync --help" for usage)`);
    }

    if (opts.json) {
      const clean = command === "check" ? { plan: result.plan } : result;
      process.stdout.write(`${JSON.stringify(clean, null, 2)}\n`);
    } else {
      printResultHuman(command, result);
    }

    return exitCode;
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return EXIT_ERROR;
  }
}
