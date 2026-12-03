# Configuration Reference

`forksync` uses two cleanly separated config layers:

1. **Repository config (`.forksync.yaml` / `.forksync.json`)**: checked into each fork repository. Describes *what* upstream to track, *how* to verify, and *how* to publish — portable across machines and safe for public repos.
2. **Host registry (`~/.config/forksync/registry.yaml` or `$FORKSYNC_REGISTRY`)**: stays on the operator's machine. Lists *which* local repos to run together, *which* AI agent CLI to escalate to, and *how* to send notifications.

## Repository Config (`.forksync.yaml`)

```yaml
version: 1
name: my-fork # Optional, defaults to directory basename

env: # Optional extra environment variables applied to git/verify/hooks
  NODE_NO_WARNINGS: "1"

upstream:
  url: https://github.com/OWNER/UPSTREAM.git
  remote: upstream        # Used by branch & semver-tag (default: upstream)
  branch: main            # Default: main
  strategy: semver-tag    # branch | subtree | semver-tag | custom
  prefix: packages/foo    # Required when strategy == subtree
  tagPattern: '^v(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$'
  bumpPolicy: minor       # major | minor | patch (default: minor, for semver-tag)
  versionFile: package.json
  reconcile:              # Optional, for semver-tag when upstream tags release branches
    enabled: true
    pattern: null         # Optional regex; {version} is substituted safely
    scanLimit: 300
    allowTagFallback: false
  resolveCommand: null    # Required when strategy == custom (must emit JSON on stdout)

fork:
  originRemote: origin    # Default: origin
  branch: main            # Fork integration branch (default: main)
  mirrorUpstreamBranch: null # Optional branch pushed with resolved upstream SHA (e.g. "upstream")
  githubRepo: null        # Optional "OWNER/REPO"; inferred from origin URL when omitted
  invariantsDoc: FORK.md  # Shown to AI agents during conflict handoff
  commitMessage: "merge(sync): sync upstream {target}"
  adaptCommitMessage: "fix(sync): adapt upstream {target}"

verify:
  setup:                  # Optional dependency install inside fresh worktree
    run: "npm ci"
    when: changed         # always | changed
    watchFiles: [package-lock.json]
    missingPath: node_modules
  commands:
    - name: build
      run: npm run build
    - name: test
      run: npm test
      env:
        CI: "true"

publish:
  mode: direct-push       # direct-push | pull-request | tag-release | release-hook
  requireAiBeforePublish: false # If true, even clean merges hand off to AI (e.g. changelog authoring)
  prePublishCommand: null # Runs in worktree before final verify & push
  preCheckCommand: null   # Hard gate right before pushing (e.g. verify changelog entry exists)
  pushBranchBeforeReleaseHook: true
  releaseCommand: null    # Required for release-hook; may emit TAG=... and RELEASE_URL=... or JSON
  readbackCommand: null   # Optional post-push verification command
  tagTemplate: "fork-v{version}"
  tagMessage: "Sync upstream {target}"
  prBranchTemplate: "chore/sync-upstream-{targetSlug}"
  prTitleTemplate: "chore(sync): merge upstream {target}"
  closeFailureIssueLabels: [] # e.g. ["sync-failed"]

ai:
  rules:
    - "Preserve all invariants in FORK.md."
  instructions: |
    Optional free-form guidance printed inside handoff.md.
```

## Host Registry (`~/.config/forksync/registry.yaml`)

```yaml
env:
  HTTPS_PROXY: http://127.0.0.1:8080

escalator:
  type: command
  command: "/path/to/your-agent-launcher.sh"

notifiers:
  - type: command
    command: "/path/to/your-notifier.sh"

repos:
  - path: ~/Code/my-plugin-fork
  - path: ~/Code/my-app-fork
    enabled: true
    # Optional per-repo overrides:
    # configPath: /custom/path/.forksync.yaml
    # escalator: { type: command, command: "..." }
    # notifiers: [...]
```

## Hook & Adapter Environment Variables

`forksync` passes these variables to `verify`, `prePublishCommand`, `preCheckCommand`, `releaseCommand`, `readbackCommand`, `escalator`, and `notifiers`:

- `FORKSYNC_REPO_NAME`, `FORKSYNC_REPO_DIR`, `FORKSYNC_WORKTREE`, `FORKSYNC_SESSION_ID`
- `FORKSYNC_BASE_BRANCH`, `FORKSYNC_ORIGIN_REMOTE`, `FORKSYNC_BASE_VERSION`, `FORKSYNC_TARGET_VERSION`, `FORKSYNC_TARGET_TAG`, `FORKSYNC_TARGET_LABEL`, `FORKSYNC_UPSTREAM_SHA`
- Publish hooks additionally receive `FORKSYNC_HEAD_SHA`, `FORKSYNC_MODE` (`clean` | `ai`), and (for readback) `FORKSYNC_TAG`, `FORKSYNC_PR_URL`.
- Escalators additionally receive `FORKSYNC_HANDOFF_FILE`, `FORKSYNC_PROMPT_FILE`, `FORKSYNC_STATUS`, and full JSON on `stdin`.
- Command notifiers receive `FORKSYNC_EVENT` and full event JSON (including pre-formatted `markdown`) on `stdin`.
