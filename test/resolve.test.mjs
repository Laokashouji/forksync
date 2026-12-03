import assert from "node:assert/strict";
import test from "node:test";

import {
  compareSemver,
  matchReconcileCommit,
  parseSemver,
  satisfiesBumpPolicy,
} from "../src/resolve.mjs";

test("parseSemver and compareSemver handle stable tags", () => {
  assert.deepEqual(parseSemver("v0.19.0"), { major: 0, minor: 19, patch: 0, version: "0.19.0" });
  assert.equal(parseSemver("v0.19.0-beta.1"), null);
  assert.equal(compareSemver(parseSemver("0.19.0"), parseSemver("0.18.2")), 1);
  assert.equal(compareSemver(parseSemver("0.18.1"), parseSemver("0.18.1")), 0);
});

test("satisfiesBumpPolicy enforces major, minor, and patch policies", () => {
  const cur = parseSemver("0.18.1");
  assert.equal(satisfiesBumpPolicy(parseSemver("0.18.2"), cur, "patch"), true);
  assert.equal(satisfiesBumpPolicy(parseSemver("0.18.2"), cur, "minor"), false);
  assert.equal(satisfiesBumpPolicy(parseSemver("0.19.0"), cur, "minor"), true);
  assert.equal(satisfiesBumpPolicy(parseSemver("0.19.0"), cur, "major"), false);
  assert.equal(satisfiesBumpPolicy(parseSemver("1.0.0"), cur, "major"), true);
});

test("matchReconcileCommit finds reconcile commits without partial version collisions", () => {
  const commits = [
    { sha: "aaa", subject: "chore(release): reconcile v0.19.0-beta.1 (#11800)" },
    { sha: "bbb", subject: "chore(release): reconcile v0.19.0 (#11868)" },
    { sha: "ccc", subject: "fix: something else" },
  ];
  assert.equal(matchReconcileCommit(commits, "0.19.0")?.sha, "bbb");
  assert.equal(matchReconcileCommit(commits, "0.19.1"), null);
  assert.equal(matchReconcileCommit(commits, "0.19.0", "reconcile v{version}")?.sha, "bbb");
});
