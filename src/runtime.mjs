import { spawnSync } from "node:child_process";
import fs from "node:fs";

const cleanupCallbacks = new Set();
let signalsAttached = false;
let shuttingDown = false;

function handleSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  runAllCleanups();
  const code = signal === "SIGINT" ? 130 : 143;
  process.exit(code);
}

function attachSignals() {
  if (signalsAttached) return;
  signalsAttached = true;
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
}

function detachSignals() {
  if (!signalsAttached) return;
  signalsAttached = false;
  process.off("SIGINT", handleSignal);
  process.off("SIGTERM", handleSignal);
}

export function registerCleanup(fn) {
  if (typeof fn !== "function") return () => {};
  cleanupCallbacks.add(fn);
  if (cleanupCallbacks.size === 1) {
    attachSignals();
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    cleanupCallbacks.delete(fn);
    if (cleanupCallbacks.size === 0) {
      detachSignals();
    }
  };
}

export function runAllCleanups() {
  const fns = Array.from(cleanupCallbacks).reverse();
  cleanupCallbacks.clear();
  detachSignals();
  for (const fn of fns) {
    try {
      fn();
    } catch {}
  }
}

export function terminateProcessGroup(pid, signal = "SIGTERM") {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      if (err?.code === "ESRCH") return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {}
}

function parsePsElapsedSeconds(raw) {
  const text = String(raw || "").trim();
  if (!text) return 0;
  // Formats: MM:SS.cc, HH:MM:SS, D-HH:MM:SS
  let days = 0;
  let rest = text;
  if (rest.includes("-")) {
    const [dPart, rPart] = rest.split("-");
    days = Number.parseInt(dPart, 10) || 0;
    rest = rPart;
  }
  const parts = rest.split(":").map((p) => Number.parseFloat(p));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 2) {
    return days * 86400 + parts[0] * 60 + parts[1];
  }
  if (parts.length === 3) {
    return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return 0;
}

/**
 * Sample cumulative CPU time (ms) for all processes in a process group.
 * Linux reads /proc directly (~1-2ms, 10ms jiffy precision, zero subprocesses).
 * macOS/BSD falls back to a single `ps` invocation.
 * Returns null if no matching process is alive or reading is unsupported.
 */
export function readProcessGroupCpuMs(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return null;

  if (process.platform === "linux") {
    let entries;
    try {
      entries = fs.readdirSync("/proc");
    } catch {
      return null;
    }
    let totalTicks = 0;
    let found = 0;
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      let stat;
      try {
        stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      } catch {
        continue;
      }
      const closeParen = stat.lastIndexOf(")");
      if (closeParen === -1) continue;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
      if (fields.length < 15) continue;
      const pid = Number.parseInt(name, 10);
      const pgrp = Number.parseInt(fields[2], 10);
      if (pid !== pgid && pgrp !== pgid) continue;

      const utime = Number.parseInt(fields[11], 10) || 0;
      const stime = Number.parseInt(fields[12], 10) || 0;
      const cutime = Number.parseInt(fields[13], 10) || 0;
      const cstime = Number.parseInt(fields[14], 10) || 0;
      totalTicks += utime + stime + cutime + cstime;
      found += 1;
    }
    // Standard Linux USER_HZ is 100 ticks/sec (10ms per tick).
    return found > 0 ? totalTicks * 10 : null;
  }

  if (process.platform === "darwin" || process.platform === "freebsd") {
    const res = spawnSync("ps", ["-ax", "-o", "pid=,pgid=,time="], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (res.status !== 0 || !res.stdout) return null;
    let totalSec = 0;
    let found = 0;
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/);
      if (!m) continue;
      const pid = Number.parseInt(m[1], 10);
      const pgrp = Number.parseInt(m[2], 10);
      if (pid !== pgid && pgrp !== pgid) continue;
      totalSec += parsePsElapsedSeconds(m[3]);
      found += 1;
    }
    return found > 0 ? Math.round(totalSec * 1000) : null;
  }

  return null;
}
