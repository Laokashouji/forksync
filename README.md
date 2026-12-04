# forksync

A tool-agnostic upstream sync, AI conflict-resolution handoff, and hard-gated release framework for maintained Git forks.

`forksync` separates **what every fork sync needs** (deterministic Git worktree isolation, upstream resolution, verification gates, remote readback, and safe local fast-forward) from **what only AI should do** (semantic merge conflict resolution, adapting to breaking upstream changes, cleaning up superseded fork patches, and writing changelogs).

- **Zero LLM cost on quiet days**: `NO_CHANGE`, `WAITING`, and clean merges that pass all verification gates finish deterministically with **0 AI tokens**.
- **Hard publish gate**: AI agents never run raw `git push`. They work inside an isolated `git worktree` and hand control back via `forksync publish <session>`, which enforces zero conflict markers, upstream ancestry, clean commits, full re-verification, and remote readback.
- **No tool lock-in**: Every external boundary — scheduler, merge driver, AI agent, release pipeline, and notifier — uses an open CLI / JSON / exit-code contract. Bring `systemd`, `cron`, `launchd`, or GitHub Actions; bring Claude Code, Codex, OpenCode, Paseo, or any custom CLI; bring webhooks, shell scripts, or GitHub Issues.
- **Zero runtime dependencies**: Pure Node.js 22+ ESM. Clone and run directly without `npm install`.

## Architecture

```mermaid
flowchart LR
    T["Trigger<br/>(cron / systemd / launchd / CI / manual)"] --> R["forksync run"]
    R --> RES["1. Resolve Upstream<br/>branch | subtree | semver-tag | custom"]
    RES -->|Up to date / Waiting| END0["Exit 0 (0 LLM tokens)"]
    RES -->|Update found| WT["2. Isolated Worktree + Merge<br/>(git + optional mergiraf)"]
    WT -->|Clean merge| VER["3. Verify Gates<br/>(setup + repo commands)"]
    VER -->|Pass| PUB["5. Hard-Gated Publish<br/>direct-push | pull-request | tag-release | release-hook"]
    WT -->|Conflict| HO["4. AI Handoff (Exit 2)<br/>handoff.md + preserved worktree"]
    VER -->|Fail| HO
    HO -->|"--escalate (optional)"| AI["Any AI Coding Agent<br/>(Codex / Claude Code / Paseo / OpenCode)"]
    AI -->|"forksync publish"| PUB
    AI -->|"forksync fail"| FAIL["Archive Log + Clean Worktree + Alert"]
    PUB --> NOTIFY["6. Readback + Local FF + Notify<br/>(command / webhook / github-issue)"]
```

## Quick Start

### 1. Install (Node.js >= 22)

```bash
git clone https://github.com/Laokashouji/forksync.git
ln -s "$PWD/forksync/bin/forksync.mjs" ~/.local/bin/forksync
forksync doctor
```

### 2. Declare `.forksync.yaml` in Your Fork Repository

```bash
cd /path/to/your-fork
forksync init --strategy semver-tag --publish-mode release-hook
```

Or pick a starting point from [`examples/`](examples/):

- [`examples/subtree-plugin.forksync.yaml`](examples/subtree-plugin.forksync.yaml) — track a subdirectory of an upstream monorepo (`subtree` + `direct-push`).
- [`examples/semver-tag-release.forksync.yaml`](examples/semver-tag-release.forksync.yaml) — track upstream minor releases with reconcile-commit alignment (`semver-tag` + `release-hook`).
- [`examples/branch-pr.forksync.yaml`](examples/branch-pr.forksync.yaml) — track `upstream/main` and open a PR for human review (`branch` + `pull-request`).

### 3. Run Single-Repo or Multi-Repo Sync

```bash
# Read-only upstream check
forksync check --repo /path/to/your-fork

# Dry-run without creating worktrees or pushing
forksync run --repo /path/to/your-fork --dry-run

# Run isolated merge + verify + publish (returns exit 2 if AI help is needed)
forksync run --repo /path/to/your-fork

# Run across all repos listed in ~/.config/forksync/registry.yaml, escalating to your AI tool only when needed
forksync run-all --escalate
```

### 4. Finish an AI Handoff Session

When `forksync run` exits with code `2`, it prints `SESSION_ID`, `WORKTREE`, and `HANDOFF` (`handoff.md`). After resolving conflicts or failing checks inside `WORKTREE` and staging resolved files (`git add`):

```bash
# Re-verifies all gates, commits cleanly, publishes/releases, verifies remote, fast-forwards local repo, notifies & cleans up
forksync publish <SESSION_ID> --note "Resolved conflicts in X and removed superseded patch Y"

# Or abort safely without pushing, archive logs, clean worktree & alert
forksync fail <SESSION_ID> --reason "Upstream removed required extension API"
```

## CLI Commands & Exit Codes

| Command | Purpose |
| --- | --- |
| `forksync check` | Read-only check for upstream updates |
| `forksync run [--escalate]` | Isolated worktree merge + verify; auto-publishes on clean or hands off / escalates |
| `forksync run-all [--escalate]` | Batch run across all enabled repos in `registry.yaml` |
| `forksync publish <session> [--note ...]` | Hard-gated verify, commit, publish/release, readback, local FF, cleanup & notify |
| `forksync fail <session> --reason ...` | Archive failure log, clean up worktree & dispatch failure alert |
| `forksync status` | List active handoff sessions and last status per registered repo |
| `forksync doctor` | Check runtime tools (`node`, `git`, `gh`, `mergiraf`), repo config & registry |
| `forksync init` | Generate a starter `.forksync.yaml` |
| `forksync ui [--port 4789]` | Start built-in zero-dependency local web dashboard & validated config editor (`127.0.0.1` only) |

| Exit Code | Meaning |
| --- | --- |
| `0` | Success (`NO_CHANGE`, `WAITING`, `SYNCED_CLEAN`, `SYNCED_AI`, `PR_OPENED`, or successfully `ESCALATED`) |
| `2` | Needs AI intervention (`CONFLICT`, `VERIFY_FAILED`, `NEEDS_AI_PUBLISH` when `--escalate` is not configured) |
| `1` | Configuration, Git, verification gate, or escalation command error |

## Agent Skill & Integrations

- **Generic Agent Skill**: [`skills/forksync/SKILL.md`](skills/forksync/SKILL.md) — drop into Claude Code, Codex, OpenCode, or any agent skill directory so agents can resolve handoffs, onboard new forks, and adapt integrations automatically.
- **Full Configuration Reference**: [`docs/config-reference.md`](docs/config-reference.md)
- **Integration Recipes** (swappable examples, none required):
  - [Coding Agents (Claude Code, Codex, OpenCode)](docs/integrations/coding-agents.md)
  - [Paseo Escalation & Scheduling Example](docs/integrations/paseo.md)
  - [Schedulers (systemd, cron, launchd, GitHub Actions)](docs/integrations/schedulers.md)
  - [Notifiers (Shell hooks, Webhooks, GitHub Issues)](docs/integrations/notifiers.md)

## Development & Tests

```bash
npm run check
npm test
```

## License

MIT
