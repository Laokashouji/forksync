---
name: forksync
description: Operate the tool-agnostic forksync CLI to sync maintained Git forks with upstream, resolve merge conflicts or verification failures inside isolated worktrees, onboard new fork repositories, and wire schedulers, AI escalators, or notifiers to whatever tools exist on the host.
---

# forksync

`forksync` is a tool-agnostic framework for keeping maintained Git forks in sync with upstream:

- **Deterministic engine (`forksync` CLI)** handles upstream resolution, isolated `git worktree` creation, merging, hard verification gates, remote readback, local fast-forward, and notifications.
- **AI agent (you)** handles only judgment-heavy work: semantic conflict resolution, adapting to upstream refactors, retiring fork patches superseded by upstream, drafting changelogs, and onboarding/wiring repos to the host's toolchain.

## Hard Rules

1. **Never run raw `git push` or create release tags manually** during a `forksync` session. Always finish via `forksync publish <session>` or `forksync fail <session>`.
2. **Never weaken or delete upstream test assertions** just to make verification pass.
3. **Never touch or dirty the user's main checkout** when a session worktree is provided — do all edits inside `WORKTREE`.
4. **Always stage resolved conflict files (`git add <file>`)** before calling `forksync publish`, otherwise the publish gate will reject unmerged index entries.

---

## Workflow 1: Resolve a Handoff Session (`CONFLICT` / `VERIFY_FAILED` / `NEEDS_AI_PUBLISH`)

Use this when invoked by an escalator, a scheduler, or a user after `forksync run` exited with code `2`.

1. **Read the handoff context first**:
   - Open `HANDOFF` (`handoff.md` in the session directory) or inspect `forksync status`.
   - Enter `WORKTREE`.
   - Read the repository's fork invariants document (default `FORK.md`, or `fork.invariantsDoc` in `.forksync.yaml`), the listed upstream commits, and any repo-specific `ai.rules` / `ai.instructions`.
2. **Resolve conflicts & semantic regressions**:
   - Inspect conflicted files (`git status`, `git diff --name-only --diff-filter=U`) or failing verification logs (`VERIFY_LOG`).
   - Preserve **both** new upstream capabilities/fixes **and** all fork invariants documented in `FORK.md`.
   - If upstream has natively and completely implemented a fix that this fork previously carried, remove the redundant fork patch cleanly and note it in `FORK.md` (and changelog if applicable).
   - Stage every resolved file (`git add <files>`).
   - If the repository requires a changelog entry or release prep (see `ai.rules` / `publish.preCheckCommand`), update it now in the worktree.
3. **Verify locally inside `WORKTREE`**:
   - Run the commands declared in `.forksync.yaml` under `verify.commands` (respect any forbidden commands listed in `ai.rules`, such as skipping slow full monorepo test suites when targeted tests are specified).
4. **Finish through the hard gate**:
   - If verification passes:
     ```bash
     forksync publish <SESSION_ID> --note "<concise summary of resolved conflicts / adaptations>"
     ```
   - If blocked after genuine investigation and you cannot safely satisfy both upstream and fork invariants:
     ```bash
     forksync fail <SESSION_ID> --reason "<concise root cause>"
     ```
5. **Report concisely**: target version, outcome (`SYNCED_AI` / `PR_OPENED` / `FAILED_NOTIFIED`), key resolution notes, and any tag / PR / release URL returned by `forksync`.

---

## Workflow 2: Onboard a New Fork Repository

1. Inspect the repository:
   - Identify upstream remote/URL, fork base branch (`main`, `fork`, etc.), and whether upstream is tracked as a full branch (`branch`), a monorepo subdirectory (`subtree`), or stable semver releases (`semver-tag`, optionally with `reconcile: { enabled: true }` if upstream tags short-lived release branches and reconciles to `main`).
   - Identify verification gates (`verify.setup` for worktree dependency installation, plus `verify.commands`).
   - Identify publish policy (`direct-push`, `pull-request`, `tag-release`, or `release-hook` delegating to an existing release script).
   - Locate or create `FORK.md` documenting all fork invariants so future AI conflict resolution knows what must be preserved.
2. Scaffold and tailor `.forksync.yaml`:
   ```bash
   forksync init --repo <repo-dir> --strategy <branch|subtree|semver-tag> --publish-mode <direct-push|pull-request|release-hook>
   ```
3. Validate safely (read-only):
   ```bash
   forksync doctor --repo <repo-dir>
   forksync check --repo <repo-dir>
   forksync run --repo <repo-dir> --dry-run
   ```
4. Register the repo in the host's `~/.config/forksync/registry.yaml` if batch scheduling (`forksync run-all`) is used.

---

## Workflow 3: Adapt Integrations to Any Host Toolchain

`forksync` intentionally does not hardcode any scheduler, agent runtime, or messaging app. When asked to wire automation on a new machine, inspect what is installed and connect the three open contracts in `~/.config/forksync/registry.yaml`:

1. **Scheduler** (invokes `forksync run-all --escalate`):
   - Linux: `systemd --user` timer or `cron`
   - macOS: `launchd` (`LaunchAgents`)
   - CI: GitHub Actions `schedule` / `workflow_dispatch` / `repository_dispatch`
   - See `docs/integrations/schedulers.md` in the `forksync` repo.
2. **AI Escalator** (`escalator: { type: command, command: "..." }`):
   - Receives structured JSON on `stdin` and environment variables (`FORKSYNC_SESSION_ID`, `FORKSYNC_WORKTREE`, `FORKSYNC_HANDOFF_FILE`, `FORKSYNC_PROMPT_FILE`, `FORKSYNC_REPO_NAME`, `FORKSYNC_STATUS`).
   - Works with synchronous CLIs (`claude -p`, `codex exec`, `opencode run`) OR asynchronous orchestrators (e.g. `paseo run`).
   - See `docs/integrations/coding-agents.md` and `docs/integrations/paseo.md`.
3. **Notifier** (`notifiers: [...]`):
   - `command`: pipes event JSON (`event`, `repoName`, `baseVersion`, `targetVersion`, `headSha`, `tag`, `prUrl`, `releaseUrl`, `markdown`, `reason`) to `stdin` of any local script (Feishu CLI, Telegram bot, macOS notification, etc.).
   - `webhook`: POSTs JSON/text (`format: raw | feishu | slack`) to `url` or `urlEnv`.
   - `github-issue`: opens/comments on failure and auto-closes on recovery (automatically skips repos where GitHub Issues are disabled).
   - See `docs/integrations/notifiers.md`.
