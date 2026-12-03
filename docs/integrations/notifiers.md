# Integration Examples: Notifiers

Notifiers can be configured globally in `~/.config/forksync/registry.yaml` (recommended for personal channels) or per repo in `.forksync.yaml`.

Every notifier optionally accepts `events: [synced_clean, synced_ai, pr_opened, failed]` to filter which outcomes trigger alerts.

## 1. Custom Shell Command (`type: command`)

`forksync` pipes the full event JSON (including a pre-formatted `markdown` summary) to `stdin`. Use this for any local CLI notifier (Feishu/Lark CLI, Telegram, macOS `osascript`, desktop toast, etc.) without putting credentials in repo files:

```yaml
notifiers:
  - type: command
    command: "~/.local/bin/my-forksync-notify.sh"
```

Example script reading JSON from `stdin`:

```bash
#!/usr/bin/env bash
set -euo pipefail
PAYLOAD="$(cat)"
EVENT="$(printf '%s' "$PAYLOAD" | jq -r '.event')"
MARKDOWN="$(printf '%s' "$PAYLOAD" | jq -r '.markdown')"
# Forward $MARKDOWN to your preferred messaging CLI...
echo "Notified event=${EVENT}"
```

## 2. Webhook (`type: webhook`)

```yaml
notifiers:
  - type: webhook
    urlEnv: FORKSYNC_WEBHOOK_URL   # Read URL from env var instead of hardcoding secrets
    format: slack                  # raw | slack | feishu
```

## 3. GitHub Issue Tracker (`type: github-issue`)

Opens or comments on a labeled issue when sync fails, and auto-closes it when a later sync succeeds. If the target repository has GitHub Issues disabled, `forksync` skips gracefully instead of failing the run.

```yaml
notifiers:
  - type: github-issue
    label: forksync-failed
```

## 4. Structured Stdout (`type: stdout`)

Emits single-line JSON events to stdout for log collectors or pipelines.
