import fs from "node:fs";
import path from "node:path";

import { execShell } from "./git.mjs";
import { renderTemplate } from "./notify.mjs";

export function buildEscalationPrompt(meta, config) {
  return [
    `你需要为仓库 ${meta.repoName} 完成一次上游同步收尾（状态：${meta.status}）。`,
    `请先完整阅读交接文件：${meta.handoffPath}`,
    `工作目录（隔离 worktree）：${meta.worktreeDir}`,
    `Fork 约定文档：${config.fork.invariantsDoc}`,
    "",
    "核心要求：",
    "1. 保留上游新增能力与修复，同时完整保留本 Fork 的约定功能；若上游已原生完整实现某项 Fork 修复，可清理冗余并同步文档。",
    "2. 严禁通过削弱或删除测试断言来迁就通过。",
    `3. 严禁直接执行 git push；解决并自检通过后必须调用：forksync publish ${meta.sessionId} --note "<一句话说明>"`,
    `4. 若尽力排查后仍无法安全通过门禁，必须调用：forksync fail ${meta.sessionId} --reason "<失败原因>"`,
  ].join("\n");
}

export function escalateToAgent(config, meta) {
  const escalator = config.escalator;
  if (!escalator) {
    return {
      invoked: false,
      ok: false,
      detail: "No escalator configured (set escalator in registry.yaml or .forksync.yaml).",
    };
  }

  const prompt = buildEscalationPrompt(meta, config);
  const promptFile = path.join(meta.sessionDir, "prompt.txt");
  fs.writeFileSync(promptFile, `${prompt}\n`, "utf8");

  const payload = {
    sessionId: meta.sessionId,
    status: meta.status,
    repoName: meta.repoName,
    repoDir: meta.repoDir,
    worktreeDir: meta.worktreeDir,
    handoffPath: meta.handoffPath,
    promptFile,
    prompt,
    baseVersion: meta.plan.baseVersion,
    targetVersion: meta.plan.targetVersion,
    targetLabel: meta.plan.targetLabel,
    upstreamSha: meta.plan.mergeSha,
    conflictedFiles: meta.conflictedFiles,
  };

  if (escalator.type && escalator.type !== "command") {
    throw new Error(`Unsupported escalator.type "${escalator.type}": expected "command".`);
  }
  if (!escalator.command) {
    throw new Error("escalator.command is required.");
  }

  const renderedCmd = renderTemplate(escalator.command, {
    session_id: meta.sessionId,
    repo_name: meta.repoName,
    repo_dir: meta.repoDir,
    worktree: meta.worktreeDir,
    handoff_file: meta.handoffPath,
    prompt_file: promptFile,
    status: meta.status,
    target_version: meta.plan.targetVersion || "",
  });

  const res = execShell(renderedCmd, {
    cwd: escalator.cwd || meta.repoDir,
    env: {
      ...config.env,
      ...(escalator.env || {}),
      FORKSYNC_SESSION_ID: meta.sessionId,
      FORKSYNC_REPO_NAME: meta.repoName,
      FORKSYNC_REPO_DIR: meta.repoDir,
      FORKSYNC_WORKTREE: meta.worktreeDir,
      FORKSYNC_HANDOFF_FILE: meta.handoffPath,
      FORKSYNC_PROMPT_FILE: promptFile,
      FORKSYNC_STATUS: meta.status,
      FORKSYNC_TARGET_VERSION: meta.plan.targetVersion || "",
    },
    input: JSON.stringify(payload),
    allowFailure: true,
  });

  return {
    invoked: true,
    ok: res.status === 0,
    exitCode: res.status,
    promptFile,
    detail: (res.stdout || res.stderr || `exit ${res.status}`).trim().slice(0, 400),
  };
}
