# Integration Example: Paseo

> This is one optional integration example. `forksync` has no dependency on Paseo and works identically with any other coding agent or scheduler.

## Pattern A (Recommended): Zero-Token Watcher + On-Demand Paseo Agent Escalation

Run `forksync run-all --escalate` from a lightweight host scheduler (`systemd`, `cron`, or `launchd`). On days with no upstream updates or clean merges, **no Paseo agent is created and 0 LLM tokens are used**. Only when `CONFLICT`, `VERIFY_FAILED`, or `NEEDS_AI_PUBLISH` occurs does `forksync` invoke Paseo to spin up a coding agent.

### 1. Create a small escalator wrapper script

```bash
#!/usr/bin/env bash
set -euo pipefail

# Clear caller agent env vars so manual runs from inside another Paseo session still target FORKSYNC_REPO_DIR.
unset PASEO_AGENT_ID PASEO_WORKSPACE_ID PASEO_SESSION_ID || true

# Reuse (or lazily create) a hidden --background workspace per repo so automated runs do not clutter the Paseo sidebar.
BG_TITLE="forksync-bg: ${FORKSYNC_REPO_NAME}"
WKS_ID="$(
  paseo workspace ls --background --json 2>/dev/null \
    | REPO_DIR="$FORKSYNC_REPO_DIR" BG_TITLE="$BG_TITLE" node -e '
        const raw = require("node:fs").readFileSync(0, "utf8").trim();
        if (!raw) process.exit(0);
        const list = JSON.parse(raw);
        const items = Array.isArray(list) ? list : (list.workspaces || []);
        const hit = items.find((w) => w.background === true && w.cwd === process.env.REPO_DIR && (w.name === process.env.BG_TITLE || w.title === process.env.BG_TITLE));
        if (hit && (hit.workspaceId || hit.id)) process.stdout.write(String(hit.workspaceId || hit.id));
      ' 2>/dev/null || true
)"
if [ -z "$WKS_ID" ]; then
  WKS_ID="$(
    paseo workspace create --isolation local --path "$FORKSYNC_REPO_DIR" --title "$BG_TITLE" --background --json \
      | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0, "utf8")); process.stdout.write(String(d.workspaceId || d.id || ""));'
  )"
fi

# Reads prompt prepared by forksync and launches a Paseo agent inside the hidden background workspace.
PROMPT="$(cat "$FORKSYNC_PROMPT_FILE")"

paseo run \
  --no-wait \
  --workspace "$WKS_ID" \
  --provider codex/gpt-5.4 \
  --mode full-access \
  --title "forksync: ${FORKSYNC_REPO_NAME} ${FORKSYNC_TARGET_VERSION}" \
  "$PROMPT"
```

> Adjust `--provider`, `--mode`, or `--thinking` to match the providers configured on your Paseo daemon (`paseo provider ls`).

### 2. Reference it in `~/.config/forksync/registry.yaml`

```yaml
escalator:
  type: command
  command: "~/.local/bin/forksync-escalate-paseo.sh"

repos:
  - path: ~/Code/my-plugin-fork
  - path: ~/Code/my-app-fork
```

Because `paseo run` launches an asynchronous agent session and returns immediately, `forksync run-all --escalate` marks the repo as `ESCALATED` and exits `0`. When the Paseo agent finishes resolving conflicts, it calls `forksync publish "$FORKSYNC_SESSION_ID"` (or `forksync fail`), which runs the hard verification gate, publishes, cleans up the worktree, and sends your notification.

## Pattern B (Alternative): Paseo Schedule Drives `forksync` Directly

If you prefer seeing every scheduled check inside Paseo's UI, create a Paseo Schedule whose prompt instructs the agent to follow [`skills/forksync/SKILL.md`](../../skills/forksync/SKILL.md):

```text
Run `forksync run --repo /path/to/repo`.
- If exit code is 0, report the status briefly and stop.
- If exit code is 2, follow the forksync skill using the printed HANDOFF file, resolve conflicts/failures in WORKTREE, verify locally, and finish via `forksync publish <SESSION_ID> --note "..."` or `forksync fail <SESSION_ID> --reason "..."`.
```
