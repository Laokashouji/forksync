import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runGit } from "../src/git.mjs";
import { startUiServer } from "../src/ui.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "forksync-ui-test-"));
}

test("forksync ui serves dashboard, enforces CSRF/Origin, validates & saves configs without polluting repo", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const repoDir = path.join(root, "demo-fork");
  const regPath = path.join(root, "registry.yaml");
  const svcLog = path.join(stateDir, "service.log");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  let ui = null;
  try {
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(svcLog, "=== test ===\n[NO_CHANGE] demo-fork\n", "utf8");

    runGit(repoDir, ["init", "-b", "fork"]);
    runGit(repoDir, ["config", "user.name", "Test"]);
    runGit(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "demo", version: "0.19.0" }));
    fs.writeFileSync(
      path.join(repoDir, ".forksync.yaml"),
      `version: 1
name: demo-fork
upstream:
  url: https://example.com/up.git
  strategy: semver-tag
  bumpPolicy: minor
  reconcile:
    enabled: true
fork:
  branch: fork
publish:
  mode: release-hook
  releaseCommand: |
    echo "TAG=fork-v0.19.501"
`,
      "utf8",
    );
    runGit(repoDir, ["add", "-A"]);
    runGit(repoDir, ["commit", "-m", "init"]);

    fs.writeFileSync(
      regPath,
      `env:
  NODE_NO_WARNINGS: "1"
repos:
  - path: ${repoDir}
    enabled: true
`,
      "utf8",
    );

    ui = await startUiServer({ host: "127.0.0.1", port: 0, registryPath: regPath, serviceLogPath: svcLog });

    // 1. Serves HTML containing CSRF meta token.
    const htmlRes = await fetch(ui.url + "/");
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, new RegExp(ui.csrfToken));

    // 2. Rejects mutating requests without CSRF token or from cross-origin.
    const noTok = await fetch(ui.url + "/api/repos/0/toggle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(noTok.status, 403);

    const badOrigin = await fetch(ui.url + "/api/repos/0/toggle", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forksync-token": ui.csrfToken,
        origin: "https://evil.example",
      },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(badOrigin.status, 403);

    // 3. Overview lists repo metadata accurately.
    const ov = await (await fetch(ui.url + "/api/overview")).json();
    assert.equal(ov.repos.length, 1);
    assert.equal(ov.repos[0].name, "demo-fork");
    assert.equal(ov.repos[0].bumpPolicy, "minor");
    assert.equal(ov.repos[0].baseVersion, "0.19.0");
    assert.equal(ov.serviceLogExists, true);

    // 4. Service log readable.
    const logData = await (await fetch(ui.url + "/api/service-log")).json();
    assert.match(logData.content, /NO_CHANGE/);

    // 5. Rejects invalid repo config without overwriting disk file.
    const badSave = await fetch(ui.url + "/api/config/repo/0", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-forksync-token": ui.csrfToken },
      body: JSON.stringify({ mode: "yaml", raw: "version: 1\nupstream:\n  strategy: bogus\n" }),
    });
    assert.equal(badSave.status, 400);
    assert.match(fs.readFileSync(path.join(repoDir, ".forksync.yaml"), "utf8"), /bumpPolicy: minor/);

    // 6. Structured save updates bumpPolicy, preserves multiline releaseCommand, and stores backup OUTSIDE repo.
    const curCfg = await (await fetch(ui.url + "/api/config/repo/0")).json();
    curCfg.parsed.upstream.bumpPolicy = "patch";
    const goodSave = await fetch(ui.url + "/api/config/repo/0", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-forksync-token": ui.csrfToken },
      body: JSON.stringify({ mode: "structured", data: curCfg.parsed }),
    });
    assert.equal(goodSave.status, 200);
    const savedPayload = await goodSave.json();
    assert.equal(savedPayload.gitDirty, true);
    const onDisk = fs.readFileSync(path.join(repoDir, ".forksync.yaml"), "utf8");
    assert.match(onDisk, /bumpPolicy: patch/);
    assert.match(onDisk, /TAG=fork-v0\.19\.501/);
    assert.equal(fs.readdirSync(repoDir).some((f) => f.endsWith(".bak")), false);
    assert.equal(fs.existsSync(path.join(stateDir, "backups", "repo-demo-fork.yaml.bak")), true);

    // 7. Toggle repo enabled flag cleanly.
    const togRes = await fetch(ui.url + "/api/repos/0/toggle", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forksync-token": ui.csrfToken },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(togRes.status, 200);
    const ov2 = await (await fetch(ui.url + "/api/overview")).json();
    assert.equal(ov2.repos[0].enabled, false);

    // 8. Inline <script> in rendered HTML must parse cleanly as valid JS (guards template literal escapes).
    const dashboardHtml = await (await fetch(ui.url + "/")).text();
    const scriptMatch = dashboardHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "expected inline <script> block");
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
  } finally {
    if (ui) await new Promise((r) => ui.server.close(r));
    process.env.FORKSYNC_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
