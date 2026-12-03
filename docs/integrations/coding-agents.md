# Integration Examples: Coding Agents (Claude Code, Codex, OpenCode, Custom CLI)

`forksync` escalates to any agent via a single shell command (`escalator.command`). The command receives:

- Environment variables: `FORKSYNC_SESSION_ID`, `FORKSYNC_WORKTREE`, `FORKSYNC_HANDOFF_FILE`, `FORKSYNC_PROMPT_FILE`, `FORKSYNC_REPO_NAME`, `FORKSYNC_REPO_DIR`, `FORKSYNC_STATUS`
- Full structured JSON payload on `stdin`

## Claude Code (`claude -p`)

```yaml
escalator:
  type: command
  command: 'claude -p "$(cat "$FORKSYNC_PROMPT_FILE")" --permission-mode bypassPermissions'
```

## OpenAI Codex CLI (`codex exec`)

```yaml
escalator:
  type: command
  command: 'codex exec --full-auto -C "$FORKSYNC_WORKTREE" "$(cat "$FORKSYNC_PROMPT_FILE")"'
```

## OpenCode (`opencode run`)

```yaml
escalator:
  type: command
  command: 'opencode run "$(cat "$FORKSYNC_PROMPT_FILE")"'
```

## Synchronous vs. Asynchronous Escalators

- **Synchronous agents** (like `claude -p` or `codex exec`) finish conflict resolution and call `forksync publish` or `forksync fail` before exiting. `forksync` automatically releases the per-repo lock before invoking the escalator, so nested `forksync publish` calls succeed cleanly and `forksync run --escalate` reports the final published status.
- **Asynchronous orchestrators** (like Paseo, a CI webhook, or a job queue) spawn work in the background and return `0`. `forksync` preserves the session worktree until the background agent calls `forksync publish` or `forksync fail`.
