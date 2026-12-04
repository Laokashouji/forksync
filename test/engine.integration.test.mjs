import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCli } from "../src/cli.mjs";
import { EXIT_NEEDS_AI, EXIT_OK, checkRepo, failSession, initRepoConfig, publishSession, runAll, runDoctor, runRepo } from "../src/engine.mjs";
import { execCmd, runGit } from "../src/git.mjs";

// Isolate integration tests from the operator's real ~/.config/forksync/registry.yaml.
process.env.FORKSYNC_REGISTRY = path.join(os.tmpdir(), `forksync-test-no-registry-${process.pid}.yaml`);

function makeTempDir(prefix = "forksync-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir, args) {
  return runGit(dir, args, {
    env: {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function writeAndCommit(dir, files, msg) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", msg]);
}

function setupBranchPair(root, { forkBranch = "main", initialFiles = {} } = {}) {
  const upstreamBare = path.join(root, "upstream.git");
  const originBare = path.join(root, "origin.git");
  const upstreamWork = path.join(root, "upstream-work");
  const forkWork = path.join(root, "fork-work");

  fs.mkdirSync(upstreamBare, { recursive: true });
  fs.mkdirSync(originBare, { recursive: true });
  git(upstreamBare, ["init", "--bare", "-b", "main"]);
  git(originBare, ["init", "--bare", "-b", forkBranch]);

  git(root, ["clone", upstreamBare, upstreamWork]);
  writeAndCommit(
    upstreamWork,
    {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2),
      "app.txt": "line1\nline2\n",
      ...initialFiles,
    },
    "chore: initial upstream",
  );
  git(upstreamWork, ["push", "-u", "origin", "main"]);

  git(root, ["clone", upstreamBare, forkWork]);
  git(forkWork, ["config", "user.name", "Test"]);
  git(forkWork, ["config", "user.email", "test@example.com"]);
  git(forkWork, ["remote", "rename", "origin", "upstream"]);
  git(forkWork, ["remote", "add", "origin", originBare]);
  if (forkBranch !== "main") {
    git(forkWork, ["checkout", "-b", forkBranch]);
  }
  git(forkWork, ["push", "-u", "origin", forkBranch]);

  return { upstreamBare, originBare, upstreamWork, forkWork };
}

test("branch strategy: clean merge auto-publishes, notifies, and subsequent run is NO_CHANGE", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  try {
    const { upstreamWork, forkWork } = setupBranchPair(root);
    const notifyLog = path.join(root, "notify.jsonl");

    writeAndCommit(
      forkWork,
      {
        "fork-only.txt": "fork feature\n",
        ".forksync.yaml": `
version: 1
name: demo-branch
upstream:
  remote: upstream
  branch: main
  strategy: branch
fork:
  originRemote: origin
  branch: main
verify:
  commands:
    - name: check-fork
      run: test -f fork-only.txt && grep -q "upstream-feature" upstream-new.txt
publish:
  mode: direct-push
notifiers:
  - type: command
    command: "cat >> ${notifyLog}; echo >> ${notifyLog}"
`,
      },
      "feat(fork): add fork feature and config",
    );
    git(forkWork, ["push", "origin", "main"]);

    writeAndCommit(
      upstreamWork,
      {
        "package.json": JSON.stringify({ name: "demo", version: "1.1.0" }, null, 2),
        "upstream-new.txt": "upstream-feature\n",
      },
      "feat: add upstream feature",
    );
    git(upstreamWork, ["push", "origin", "main"]);

    const res = await runRepo(forkWork);
    assert.equal(res.exitCode, EXIT_OK);
    assert.equal(res.status, "SYNCED_CLEAN");
    assert.equal(res.plan.targetVersion, "1.1.0");
    assert.equal(fs.existsSync(path.join(forkWork, "upstream-new.txt")), true);

    const events = fs
      .readFileSync(notifyLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "synced_clean");
    assert.equal(events[0].targetVersion, "1.1.0");

    const res2 = await runRepo(forkWork);
    assert.equal(res2.exitCode, EXIT_OK);
    assert.equal(res2.status, "NO_CHANGE");
  } finally {
    process.env.FORKSYNC_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conflict handoff -> hard publish gate -> AI fix -> publish succeeds", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  try {
    const { upstreamWork, forkWork } = setupBranchPair(root);
    writeAndCommit(
      forkWork,
      {
        "app.txt": "fork-line1\nline2\n",
        ".forksync.yaml": `
version: 1
name: demo-conflict
upstream:
  remote: upstream
  branch: main
  strategy: branch
fork:
  originRemote: origin
  branch: main
verify:
  commands:
    - name: both-present
      run: grep -q "fork-line1" app.txt && grep -q "upstream-line1" app.txt
publish:
  mode: direct-push
`,
      },
      "feat(fork): edit app.txt",
    );
    git(forkWork, ["push", "origin", "main"]);

    writeAndCommit(
      upstreamWork,
      {
        "package.json": JSON.stringify({ name: "demo", version: "1.2.0" }, null, 2),
        "app.txt": "upstream-line1\nline2\n",
      },
      "feat: upstream edits app.txt",
    );
    git(upstreamWork, ["push", "origin", "main"]);

    const runRes = await runRepo(forkWork);
    assert.equal(runRes.exitCode, EXIT_NEEDS_AI);
    assert.equal(runRes.status, "CONFLICT");
    assert.deepEqual(runRes.conflictedFiles, ["app.txt"]);
    assert.equal(fs.existsSync(runRes.handoffPath), true);

    // Publish must reject while conflicts exist.
    await assert.rejects(() => publishSession(runRes.sessionId), /Unresolved merge conflicts/);

    // Resolve improperly so verify fails; publish must block.
    fs.writeFileSync(path.join(runRes.worktreeDir, "app.txt"), "only-upstream\n", "utf8");
    git(runRes.worktreeDir, ["add", "app.txt"]);
    await assert.rejects(() => publishSession(runRes.sessionId), /Publish gate failed/);

    // Properly preserve both fork and upstream behavior.
    fs.writeFileSync(
      path.join(runRes.worktreeDir, "app.txt"),
      "fork-line1\nupstream-line1\nline2\n",
      "utf8",
    );
    const pubRes = await publishSession(runRes.sessionId, { note: "merged both lines" });
    assert.equal(pubRes.exitCode, EXIT_OK);
    assert.equal(pubRes.status, "SYNCED_AI");
    assert.equal(fs.existsSync(runRes.worktreeDir), false);
    assert.match(fs.readFileSync(path.join(forkWork, "app.txt"), "utf8"), /upstream-line1/);
  } finally {
    process.env.FORKSYNC_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verify failure hands off and failSession archives log and notifies without pushing", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  try {
    const { upstreamWork, forkWork } = setupBranchPair(root);
    const notifyLog = path.join(root, "fail-notify.json");
    writeAndCommit(
      forkWork,
      {
        ".forksync.yaml": `
version: 1
name: demo-fail
upstream:
  remote: upstream
  branch: main
  strategy: branch
fork:
  originRemote: origin
  branch: main
verify:
  commands:
    - name: strict-check
      run: grep -q "MUST_EXIST" app.txt
publish:
  mode: direct-push
notifiers:
  - type: command
    command: "cat > ${notifyLog}"
`,
      },
      "chore: add config",
    );
    git(forkWork, ["push", "origin", "main"]);
    const beforeSha = git(forkWork, ["rev-parse", "origin/main"]).stdout.trim();

    writeAndCommit(upstreamWork, { "other.txt": "hello\n" }, "feat: unrelated upstream file");
    git(upstreamWork, ["push", "origin", "main"]);

    const runRes = await runRepo(forkWork);
    assert.equal(runRes.exitCode, EXIT_NEEDS_AI);
    assert.equal(runRes.status, "VERIFY_FAILED");

    const failRes = await failSession(runRes.sessionId, { reason: "cannot satisfy strict-check" });
    assert.equal(failRes.status, "FAILED_NOTIFIED");
    assert.equal(fs.existsSync(runRes.worktreeDir), false);
    const afterSha = git(forkWork, ["rev-parse", "origin/main"]).stdout.trim();
    assert.equal(afterSha, beforeSha);
    const notified = JSON.parse(fs.readFileSync(notifyLog, "utf8"));
    assert.equal(notified.event, "failed");
    assert.equal(notified.reason, "cannot satisfy strict-check");
  } finally {
    process.env.FORKSYNC_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("subtree strategy mirrors monorepo subdirectory and updates mirrorUpstreamBranch", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  try {
    const monoBare = path.join(root, "mono.git");
    const monoWork = path.join(root, "mono-work");
    const originBare = path.join(root, "plugin-origin.git");
    const forkWork = path.join(root, "plugin-fork");

    fs.mkdirSync(monoBare, { recursive: true });
    fs.mkdirSync(originBare, { recursive: true });
    git(monoBare, ["init", "--bare", "-b", "main"]);
    git(originBare, ["init", "--bare", "-b", "main"]);

    git(root, ["clone", monoBare, monoWork]);
    writeAndCommit(
      monoWork,
      {
        "README.md": "monorepo\n",
        "packages/my-plugin/package.json": JSON.stringify({ name: "my-plugin", version: "0.1.0" }),
        "packages/my-plugin/index.js": "export const v = 1;\n",
      },
      "chore: init monorepo",
    );
    git(monoWork, ["push", "-u", "origin", "main"]);

    // Bootstrap fork from initial subtree split.
    git(monoWork, ["subtree", "split", "--prefix=packages/my-plugin", "HEAD", "-b", "init-split"]);
    fs.mkdirSync(forkWork, { recursive: true });
    git(forkWork, ["init", "-b", "main"]);
    git(forkWork, ["config", "user.name", "Test"]);
    git(forkWork, ["config", "user.email", "test@example.com"]);
    git(forkWork, ["remote", "add", "origin", originBare]);
    git(forkWork, ["fetch", monoWork, "init-split:refs/heads/upstream"]);
    git(forkWork, ["merge", "--ff-only", "upstream"]);
    writeAndCommit(
      forkWork,
      {
        "fork-patch.js": "export const patch = true;\n",
        ".forksync.yaml": `
version: 1
name: my-plugin-fork
upstream:
  url: ${monoBare}
  branch: main
  strategy: subtree
  prefix: packages/my-plugin
fork:
  originRemote: origin
  branch: main
  mirrorUpstreamBranch: upstream
verify:
  commands:
    - name: check-files
      run: test -f fork-patch.js && test -f index.js
publish:
  mode: direct-push
`,
      },
      "feat(fork): add patch and config",
    );
    git(forkWork, ["push", "-u", "origin", "main", "upstream"]);

    // Upstream updates packages/my-plugin
    writeAndCommit(
      monoWork,
      {
        "packages/my-plugin/package.json": JSON.stringify({ name: "my-plugin", version: "0.2.0" }),
        "packages/my-plugin/extra.js": "export const extra = 2;\n",
      },
      "feat(my-plugin): add extra.js",
    );
    git(monoWork, ["push", "origin", "main"]);

    const res = await runRepo(forkWork);
    assert.equal(res.exitCode, EXIT_OK);
    assert.equal(res.status, "SYNCED_CLEAN");
    assert.equal(res.plan.targetVersion, "0.2.0");
    assert.equal(fs.existsSync(path.join(forkWork, "extra.js")), true);
    const originUpstreamSha = git(originBare, ["rev-parse", "refs/heads/upstream"]).stdout.trim();
    assert.equal(originUpstreamSha, res.plan.mergeSha);
  } finally {
    process.env.FORKSYNC_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("semver-tag + reconcile + bumpPolicy minor + release-hook handles patch skip, waiting, and release", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  try {
    const { upstreamWork, forkWork, originBare } = setupBranchPair(root, {
      forkBranch: "fork",
      initialFiles: {
        "package.json": JSON.stringify({ name: "paseo-like", version: "0.18.1" }, null, 2),
      },
    });

    writeAndCommit(
      forkWork,
      {
        ".forksync.yaml": `
version: 1
name: paseo-like
upstream:
  remote: upstream
  branch: main
  strategy: semver-tag
  bumpPolicy: minor
  reconcile:
    enabled: true
fork:
  originRemote: origin
  branch: fork
verify:
  commands:
    - name: version-present
      run: test -f package.json
publish:
  mode: release-hook
  releaseCommand: |
    tag="fork-v\${FORKSYNC_TARGET_VERSION}"
    git tag -a "$tag" "$FORKSYNC_HEAD_SHA" -m "Release $tag"
    git push "$FORKSYNC_ORIGIN_REMOTE" "refs/tags/$tag"
    echo "TAG=$tag"
    echo "RELEASE_URL=https://example.com/releases/$tag"
`,
      },
      "chore: add forksync config",
    );
    git(forkWork, ["push", "origin", "fork"]);

    // 1) Patch release v0.18.2 should be skipped under minor bump policy.
    writeAndCommit(
      upstreamWork,
      { "package.json": JSON.stringify({ name: "paseo-like", version: "0.18.2" }, null, 2) },
      "chore(release): 0.18.2",
    );
    git(upstreamWork, ["tag", "v0.18.2"]);
    git(upstreamWork, ["push", "origin", "main", "v0.18.2"]);

    const patchCheck = checkRepo(forkWork);
    assert.equal(patchCheck.plan.needed, false);
    assert.match(patchCheck.plan.reason, /below-bump-policy/);

    // 2) Minor tag v0.19.0 cut on a release branch before reconcile lands on main -> WAITING.
    git(upstreamWork, ["checkout", "-b", "release/0.19"]);
    writeAndCommit(
      upstreamWork,
      {
        "package.json": JSON.stringify({ name: "paseo-like", version: "0.19.0" }, null, 2),
        "new-019.txt": "hello 0.19\n",
      },
      "chore(release): cut 0.19.0",
    );
    git(upstreamWork, ["tag", "v0.19.0"]);
    git(upstreamWork, ["push", "origin", "v0.19.0"]);
    git(upstreamWork, ["checkout", "main"]);

    const waitRes = await runRepo(forkWork);
    assert.equal(waitRes.exitCode, EXIT_OK);
    assert.equal(waitRes.status, "WAITING");
    assert.equal(waitRes.plan.reason, "waiting-for-reconcile");

    // 3) Reconcile commit lands on upstream/main -> clean merge + release-hook pushes tag.
    writeAndCommit(
      upstreamWork,
      {
        "package.json": JSON.stringify({ name: "paseo-like", version: "0.19.0" }, null, 2),
        "new-019.txt": "hello 0.19\n",
      },
      "chore(release): reconcile v0.19.0 (#11868)",
    );
    git(upstreamWork, ["push", "origin", "main"]);

    const relRes = await runRepo(forkWork);
    assert.equal(relRes.exitCode, EXIT_OK);
    assert.equal(relRes.status, "SYNCED_CLEAN");
    assert.equal(relRes.plan.resolution, "reconcile-commit");
    assert.equal(relRes.publish.tag, "fork-v0.19.0");
    assert.equal(relRes.publish.releaseUrl, "https://example.com/releases/fork-v0.19.0");
    const remoteTag = git(originBare, ["tag", "-l", "fork-v0.19.0"]).stdout.trim();
    assert.equal(remoteTag, "fork-v0.19.0");
  } finally {
    process.env.FORKSYNC_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("run-all --escalate skips clean/no-change repos and invokes escalator only on conflict", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  try {
    const pairA = setupBranchPair(path.join(root, "repoA"));
    const pairB = setupBranchPair(path.join(root, "repoB"));
    const escalatorLog = path.join(root, "escalator.log");
    const cliBin = path.resolve("bin/forksync.mjs");

    writeAndCommit(
      pairA.forkWork,
      {
        ".forksync.yaml": `
version: 1
name: repo-a
upstream: { remote: upstream, branch: main, strategy: branch }
fork: { originRemote: origin, branch: main }
publish: { mode: direct-push }
`,
      },
      "chore: config A",
    );
    git(pairA.forkWork, ["push", "origin", "main"]);

    writeAndCommit(
      pairB.forkWork,
      {
        "app.txt": "fork-B\n",
        ".forksync.yaml": `
version: 1
name: repo-b
upstream: { remote: upstream, branch: main, strategy: branch }
fork: { originRemote: origin, branch: main }
publish: { mode: direct-push }
`,
      },
      "feat: edit B",
    );
    git(pairB.forkWork, ["push", "origin", "main"]);

    writeAndCommit(pairB.upstreamWork, { "app.txt": "upstream-B\n" }, "feat: upstream B");
    git(pairB.upstreamWork, ["push", "origin", "main"]);

    const escalatorScript = path.join(root, "mock-agent.sh");
    fs.writeFileSync(
      escalatorScript,
      `#!/usr/bin/env bash
set -euo pipefail
echo "$FORKSYNC_REPO_NAME:$FORKSYNC_SESSION_ID" >> "${escalatorLog}"
printf 'fork-B\\nupstream-B\\n' > "$FORKSYNC_WORKTREE/app.txt"
git -C "$FORKSYNC_WORKTREE" add app.txt
node "${cliBin}" publish "$FORKSYNC_SESSION_ID" --note "mock agent resolved"
`,
      { mode: 0o755 },
    );

    const regPath = path.join(root, "registry.yaml");
    fs.writeFileSync(
      regPath,
      `
escalator:
  type: command
  command: "${escalatorScript}"
repos:
  - path: ${pairA.forkWork}
  - path: ${pairB.forkWork}
`,
      "utf8",
    );

    const allRes = await runAll({ registryPath: regPath, escalate: true });
    assert.equal(allRes.exitCode, EXIT_OK);
    assert.equal(allRes.results[0].status, "NO_CHANGE");
    assert.equal(allRes.results[1].status, "SYNCED_AI");

    // Escalator was invoked ONLY for repo-b, zero calls for repo-a.
    const calls = fs.readFileSync(escalatorLog, "utf8").trim().split("\n");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^repo-b:/);

    // Also smoke-test init, doctor, and CLI help.
    const initDir = path.join(root, "fresh-repo");
    fs.mkdirSync(initDir, { recursive: true });
    const initRes = initRepoConfig(initDir, { strategy: "semver-tag", publishMode: "release-hook" });
    assert.equal(fs.existsSync(initRes.path), true);
    const docRes = runDoctor({ registryPath: regPath });
    assert.equal(docRes.ok, true);
    assert.equal(await runCli(["--help"]), EXIT_OK);
  } finally {
    process.env.FORKSYNC_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("requireAiBeforePublish hands off clean merge and preserves diverged local commits safely", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  try {
    const { upstreamWork, forkWork } = setupBranchPair(root);
    writeAndCommit(
      forkWork,
      {
        "CHANGELOG.md": "# Changelog\n",
        ".forksync.yaml": `
version: 1
name: demo-ai-publish
upstream:
  remote: upstream
  branch: main
  strategy: branch
fork:
  originRemote: origin
  branch: main
verify:
  commands:
    - name: ok
      run: test -f app.txt
publish:
  mode: direct-push
  requireAiBeforePublish: true
  preCheckCommand: grep -q "1.3.0" CHANGELOG.md
`,
      },
      "chore: add config",
    );
    git(forkWork, ["push", "origin", "main"]);

    // Create an unpushed local commit on main to verify forksync never overwrites it.
    writeAndCommit(forkWork, { "local-wip.txt": "keep me\n" }, "wip: local unpushed work");

    writeAndCommit(
      upstreamWork,
      {
        "package.json": JSON.stringify({ name: "demo", version: "1.3.0" }, null, 2),
        "upstream-130.txt": "v1.3.0\n",
      },
      "feat: release 1.3.0",
    );
    git(upstreamWork, ["push", "origin", "main"]);

    const runRes = await runRepo(forkWork);
    assert.equal(runRes.exitCode, EXIT_NEEDS_AI);
    assert.equal(runRes.status, "NEEDS_AI_PUBLISH");

    // Pre-check must fail before changelog is updated.
    await assert.rejects(() => publishSession(runRes.sessionId), /Command failed/);

    fs.appendFileSync(path.join(runRes.worktreeDir, "CHANGELOG.md"), "\n## 1.3.0\n- Synced\n");
    const pubRes = await publishSession(runRes.sessionId, { note: "wrote changelog for 1.3.0" });
    assert.equal(pubRes.exitCode, EXIT_OK);
    assert.equal(pubRes.status, "SYNCED_AI");
    assert.equal(pubRes.publish.localSync.skippedReason, "local-branch-ahead-or-diverged");
    assert.equal(fs.existsSync(path.join(forkWork, "local-wip.txt")), true);
  } finally {
    process.env.FORKSYNC_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("unregistered repo does not inherit notifiers from auto-discovered host registry", async () => {
  const root = makeTempDir();
  const stateDir = path.join(root, "state");
  const prevState = process.env.FORKSYNC_STATE_DIR;
  const prevReg = process.env.FORKSYNC_REGISTRY;
  process.env.FORKSYNC_STATE_DIR = stateDir;

  try {
    const { upstreamWork, forkWork } = setupBranchPair(root);
    const leakedMarker = path.join(root, "should-not-exist.txt");
    const fakeHostReg = path.join(root, "host-registry.yaml");
    fs.writeFileSync(
      fakeHostReg,
      `
notifiers:
  - type: command
    command: "echo LEAKED > ${leakedMarker}"
repos:
  - path: ${path.join(root, "some-other-repo")}
`,
      "utf8",
    );
    process.env.FORKSYNC_REGISTRY = fakeHostReg;

    writeAndCommit(
      forkWork,
      {
        ".forksync.yaml": `
version: 1
name: unregistered-demo
upstream: { remote: upstream, branch: main, strategy: branch }
fork: { originRemote: origin, branch: main }
publish: { mode: direct-push }
`,
      },
      "chore: add config",
    );
    git(forkWork, ["push", "origin", "main"]);
    writeAndCommit(upstreamWork, { "a.txt": "hi\n" }, "feat: upstream commit");
    git(upstreamWork, ["push", "origin", "main"]);

    const res = await runRepo(forkWork);
    assert.equal(res.status, "SYNCED_CLEAN");
    assert.equal(fs.existsSync(leakedMarker), false);
  } finally {
    process.env.FORKSYNC_STATE_DIR = prevState;
    process.env.FORKSYNC_REGISTRY = prevReg;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
