import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { execCmdAsync, execShellAsync } from "../src/git.mjs";

test("execCmdAsync resets idle timer on streaming output without triggering CPU probe", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forksync-wd-chatty-"));
  const logPath = path.join(dir, "step.log");
  try {
    const script = `
      let n = 0;
      const iv = setInterval(() => {
        n += 1;
        console.log("tick-" + n);
        if (n >= 5) {
          clearInterval(iv);
          process.exit(0);
        }
      }, 70);
    `;
    const res = await execCmdAsync(process.execPath, ["-e", script], {
      idleTimeoutMs: 220,
      cpuProbeMs: 100,
      logPath,
      allowFailure: true,
    });
    assert.equal(res.status, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.cpuRenewals, 0);
    assert.match(res.stdout, /tick-5/);
    assert.match(fs.readFileSync(logPath, "utf8"), /tick-5/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("execShellAsync kills silent hung process group on idle timeout when CPU is inactive", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forksync-wd-hung-"));
  const pidFile = path.join(dir, "child.pid");
  const logPath = path.join(dir, "hung.log");
  try {
    const res = await execShellAsync(`sleep 30 & echo $! > "${pidFile}"; wait`, {
      idleTimeoutMs: 140,
      cpuProbeMs: 140,
      cpuMinDeltaMs: 30,
      killGraceMs: 300,
      logPath,
      allowFailure: true,
    });
    assert.equal(res.status, 124);
    assert.equal(res.timedOut, true);
    assert.equal(res.timeoutReason, "idle");
    assert.match(res.stderr, /idle timeout/);
    assert.match(fs.readFileSync(logPath, "utf8"), /idle timeout/);

    // Verify background descendant in the process group was also terminated.
    const childPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    await new Promise((r) => setTimeout(r, 80));
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "descendant process in killed process group must not linger");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("execCmdAsync renews idle window when silent process is actively consuming CPU", async () => {
  // Runs silent CPU work for ~550ms, well beyond idleTimeoutMs (140ms) + cpuProbeMs (140ms).
  const script = `
    const end = Date.now() + 550;
    let x = 0;
    while (Date.now() < end) {
      x = (x + 1) % 1000003;
    }
    console.log("done-" + x);
  `;
  const res = await execCmdAsync(process.execPath, ["-e", script], {
    idleTimeoutMs: 140,
    cpuProbeMs: 140,
    cpuMinDeltaMs: 20,
    maxTimeoutMs: 5000,
    allowFailure: true,
  });
  assert.equal(res.status, 0);
  assert.equal(res.timedOut, false);
  assert.ok(res.cpuRenewals >= 1, `expected >= 1 CPU renewal, got ${res.cpuRenewals}`);
  assert.match(res.stdout, /done-/);
});

test("execCmdAsync enforces maxTimeoutMs hard cap even on infinite CPU spinloop", async () => {
  const script = `
    let x = 0;
    while (true) {
      x = (x + 1) % 1000003;
    }
  `;
  const res = await execCmdAsync(process.execPath, ["-e", script], {
    idleTimeoutMs: 120,
    cpuProbeMs: 100,
    cpuMinDeltaMs: 10,
    maxTimeoutMs: 380,
    killGraceMs: 300,
    allowFailure: true,
  });
  assert.equal(res.status, 124);
  assert.equal(res.timedOut, true);
  assert.equal(res.timeoutReason, "max");
  assert.match(res.stderr, /hard limit/);
});

test("SIGTERM signal triggers graceful cleanup of held repo lock", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "forksync-wd-sig-"));
  const lockFile = path.join(stateDir, "locks", "demo-repo.lock");
  const sessionModule = path.resolve(import.meta.dirname, "../src/session.mjs");
  try {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          import { acquireRepoLock } from ${JSON.stringify(sessionModule)};
          acquireRepoLock("demo-repo");
          console.log("LOCKED");
          setInterval(() => {}, 1000);
        `,
      ],
      {
        env: { ...process.env, FORKSYNC_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("timed out waiting for LOCKED")), 5000);
      child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        if (buf.includes("LOCKED")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`child exited early with ${code}`));
      });
    });

    assert.equal(fs.existsSync(lockFile), true, "lock file should exist before SIGTERM");
    child.kill("SIGTERM");

    const exitCode = await new Promise((resolve) => child.on("close", (code) => resolve(code)));
    assert.equal(exitCode, 143);
    assert.equal(fs.existsSync(lockFile), false, "lock file must be removed cleanly on SIGTERM");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
