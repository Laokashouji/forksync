import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml, stringifyYaml } from "../src/yaml.mjs";

test("parseYaml handles nested maps, sequences, URLs, comments, and block scalars", () => {
  const doc = `
# Top comment
version: 1
name: my-fork # trailing comment
enabled: true
disabled: false
empty_val: null
upstream:
  url: https://github.com/owner/repo.git#main
  strategy: semver-tag
  reconcile:
    enabled: true
    scanLimit: 300
verify:
  setup:
    run: "npm ci"
    watchFiles: [package-lock.json, "pnpm-lock.yaml"]
  commands:
    - name: build
      run: npm run build
      env: { CI: "true", NODE_ENV: test }
    - name: lint
      run: npm run lint
ai:
  rules:
    - "Keep: colons and # hashes safe"
    - 'Single ''quoted'' value'
  instructions: |
    Line one
    Line two
`;

  const parsed = parseYaml(doc);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.name, "my-fork");
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.disabled, false);
  assert.equal(parsed.empty_val, null);
  assert.equal(parsed.upstream.url, "https://github.com/owner/repo.git#main");
  assert.equal(parsed.upstream.reconcile.scanLimit, 300);
  assert.deepEqual(parsed.verify.setup.watchFiles, ["package-lock.json", "pnpm-lock.yaml"]);
  assert.equal(parsed.verify.commands.length, 2);
  assert.deepEqual(parsed.verify.commands[0].env, { CI: "true", NODE_ENV: "test" });
  assert.deepEqual(parsed.ai.rules, ["Keep: colons and # hashes safe", "Single 'quoted' value"]);
  assert.equal(parsed.ai.instructions, "Line one\nLine two\n");
});

test("parseYaml supports JSON passthrough and zero-indented sequences", () => {
  assert.deepEqual(parseYaml('{"a": 1, "b": ["x"]}'), { a: 1, b: ["x"] });
  const parsed = parseYaml("items:\n- alpha\n- beta\n");
  assert.deepEqual(parsed, { items: ["alpha", "beta"] });
});

test("stringifyYaml round-trips structured configs cleanly", () => {
  const original = {
    version: 1,
    name: "demo",
    upstream: { url: "https://example.com/a.git", strategy: "branch" },
    verify: { commands: [{ name: "test", run: "npm test" }] },
    ai: { rules: ["Preserve FORK.md", "No raw git push: always use publish"] },
  };
  const yaml = stringifyYaml(original);
  assert.deepEqual(parseYaml(yaml), original);
});
