import { commandExists, execCmd, execShell } from "./git.mjs";

export function renderTemplate(template, vars) {
  return String(template ?? "").replace(/\{([A-Za-z0-9_]+)\}/g, (_, key) => {
    const val = vars[key];
    return val === undefined || val === null ? "" : String(val);
  });
}

function buildDefaultMarkdown(event) {
  const lines = [];
  if (event.event === "synced_clean") {
    lines.push(`**${event.repoName} 已同步上游 ${event.targetVersion}（无冲突）**`);
  } else if (event.event === "synced_ai") {
    lines.push(`**${event.repoName} 已同步上游 ${event.targetVersion}（AI 解冲突）**`);
  } else if (event.event === "pr_opened") {
    lines.push(`**${event.repoName} 已创建上游同步 PR（${event.targetVersion}）**`);
  } else if (event.event === "failed") {
    lines.push(`**${event.repoName} 自动同步失败（需人工处理）**`);
  } else {
    lines.push(`**${event.repoName} 同步状态：${event.event}**`);
  }

  lines.push(`- **版本**：\`${event.baseVersion}\` -> \`${event.targetLabel || event.targetVersion}\``);
  if (event.headSha) {
    lines.push(`- **提交**：\`${event.headSha.slice(0, 9)}\`（上游 \`${event.upstreamSha?.slice(0, 9) || "n/a"}\`）`);
  }
  if (event.tag) {
    lines.push(`- **标签**：\`${event.tag}\``);
  }
  if (event.prUrl) {
    lines.push(`- **PR**：${event.prUrl}`);
  }
  if (event.releaseUrl) {
    lines.push(`- **发布/流水线**：${event.releaseUrl}`);
  }
  if (event.verifySummary) {
    lines.push(`- **验证结果**：${event.verifySummary}`);
  }
  if (event.note) {
    lines.push(`- **处理说明**：${event.note}`);
  }
  if (event.reason) {
    lines.push(`- **失败原因**：${event.reason}`);
  }
  if (event.localSyncNote) {
    lines.push(`- **本地仓库**：${event.localSyncNote}`);
  }
  return lines.join("\n");
}

async function sendWebhook(notifier, event) {
  const url = notifier.url || (notifier.urlEnv ? process.env[notifier.urlEnv] : null);
  if (!url) {
    return { type: "webhook", ok: false, skipped: true, detail: "missing webhook url" };
  }
  const bodyObj =
    notifier.format === "feishu"
      ? { msg_type: "text", content: { text: event.markdown } }
      : notifier.format === "slack"
        ? { text: event.markdown }
        : event;

  const headers = { "content-type": "application/json", ...(notifier.headers || {}) };
  const timeoutMs = (Number(notifier.timeoutSec) > 0 ? Number(notifier.timeoutSec) : 30) * 1000;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(bodyObj),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    type: "webhook",
    ok: res.ok,
    status: res.status,
    detail: res.ok ? `HTTP ${res.status}` : `HTTP ${res.status} ${(await res.text()).slice(0, 160)}`,
  };
}

function sendCommand(notifier, event, config) {
  if (!notifier.command) {
    return { type: "command", ok: false, skipped: true, detail: "missing command" };
  }
  const timeoutMs = (Number(notifier.timeoutSec) > 0 ? Number(notifier.timeoutSec) : 60) * 1000;
  const res = execShell(notifier.command, {
    cwd: config.repoDir,
    env: {
      ...config.env,
      FORKSYNC_EVENT: event.event,
      FORKSYNC_REPO_NAME: event.repoName,
      FORKSYNC_TARGET_VERSION: event.targetVersion || "",
      FORKSYNC_BASE_VERSION: event.baseVersion || "",
    },
    input: JSON.stringify(event),
    allowFailure: true,
    timeoutMs,
  });
  return {
    type: "command",
    ok: res.status === 0,
    detail: (res.stdout || res.stderr || `exit ${res.status}`).trim().slice(0, 200),
  };
}

function sendGitHubIssue(notifier, event, config) {
  const ghRepo = notifier.repo || config.fork.githubRepo;
  if (!ghRepo || !commandExists("gh")) {
    return { type: "github-issue", ok: true, skipped: true, detail: "gh or githubRepo unavailable" };
  }

  // Only open/comment issues on failures; auto-close on success when configured.
  const label = notifier.label || "forksync-failed";
  const repoCheck = execCmd(
    "gh",
    ["repo", "view", ghRepo, "--json", "hasIssuesEnabled", "--jq", ".hasIssuesEnabled"],
    { allowFailure: true, env: config.env },
  );
  if (repoCheck.status !== 0 || repoCheck.stdout.trim() !== "true") {
    return {
      type: "github-issue",
      ok: true,
      skipped: true,
      detail: `issues disabled or inaccessible on ${ghRepo}`,
    };
  }

  if (event.event === "failed") {
    const title = notifier.title || `[forksync] ${event.repoName} upstream sync failed`;
    execCmd("gh", ["label", "create", label, "-R", ghRepo, "--color", "d73a4a"], {
      allowFailure: true,
      env: config.env,
    });
    const listRes = execCmd(
      "gh",
      ["issue", "list", "-R", ghRepo, "--state", "open", "--label", label, "--json", "number", "--jq", ".[0].number // empty"],
      { allowFailure: true, env: config.env },
    );
    const existing = listRes.stdout.trim();
    if (existing) {
      const c = execCmd("gh", ["issue", "comment", existing, "-R", ghRepo, "--body", event.markdown], {
        allowFailure: true,
        env: config.env,
      });
      return { type: "github-issue", ok: c.status === 0, detail: `commented #${existing}` };
    }
    const created = execCmd(
      "gh",
      ["issue", "create", "-R", ghRepo, "--label", label, "--title", title, "--body", event.markdown],
      { allowFailure: true, env: config.env },
    );
    return {
      type: "github-issue",
      ok: created.status === 0,
      detail: (created.stdout || created.stderr).trim().slice(0, 200),
    };
  }

  if (event.event === "synced_clean" || event.event === "synced_ai") {
    const listRes = execCmd(
      "gh",
      ["issue", "list", "-R", ghRepo, "--state", "open", "--label", label, "--json", "number", "--jq", ".[].number"],
      { allowFailure: true, env: config.env },
    );
    const numbers = listRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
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
          `已自动同步上游 ${event.targetLabel || event.targetVersion}（${event.headSha?.slice(0, 9) || ""}）。`,
        ],
        { allowFailure: true, env: config.env },
      );
    }
    return {
      type: "github-issue",
      ok: true,
      detail: numbers.length > 0 ? `closed ${numbers.map((n) => `#${n}`).join(", ")}` : "no open issues",
    };
  }

  return { type: "github-issue", ok: true, skipped: true, detail: "ignored event" };
}

export async function dispatchNotifications(config, rawEvent, options = {}) {
  if (options.noNotify) return [];
  const notifiers = config.notifiers || [];
  if (notifiers.length === 0) return [];

  const event = {
    ...rawEvent,
    timestamp: new Date().toISOString(),
  };
  event.markdown = rawEvent.markdown || buildDefaultMarkdown(event);

  const results = [];
  for (const notifier of notifiers) {
    if (Array.isArray(notifier.events) && notifier.events.length > 0) {
      if (!notifier.events.includes(event.event)) continue;
    }
    try {
      if (notifier.type === "stdout") {
        process.stdout.write(`${JSON.stringify(event)}\n`);
        results.push({ type: "stdout", ok: true, detail: "printed" });
      } else if (notifier.type === "command") {
        results.push(sendCommand(notifier, event, config));
      } else if (notifier.type === "webhook") {
        results.push(await sendWebhook(notifier, event));
      } else if (notifier.type === "github-issue") {
        results.push(sendGitHubIssue(notifier, event, config));
      }
    } catch (err) {
      results.push({ type: notifier.type, ok: false, detail: err.message });
    }
  }
  return results;
}
