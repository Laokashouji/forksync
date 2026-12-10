# Integration Examples: Schedulers & Triggers

`forksync` does not include a built-in daemon or poller. Invoke `forksync run` or `forksync run-all --escalate` from whichever scheduler fits your environment.

## Linux `systemd` User Timer (Recommended on Linux Dev Machines)

`~/.config/systemd/user/forksync.service`:

```ini
[Unit]
Description=Run forksync across registered fork repositories

[Service]
Type=oneshot
ExecStart=/usr/bin/env forksync run-all --escalate
# forksync enforces per-step idle/CPU watchdogs internally, so avoid killing multi-repo runs with a fixed total wall-clock cap.
TimeoutStartSec=infinity
```

`~/.config/systemd/user/forksync.timer`:

```ini
[Unit]
Description=Daily forksync upstream check

[Timer]
OnCalendar=*-*-* 08:30:00
Persistent=true

[Install]
WantedBy=timers.target
```

Enable with:

```bash
systemctl --user daemon-reload
systemctl --user enable --now forksync.timer
systemctl --user list-timers forksync.timer
```

## Cron

```cron
30 8 * * * /usr/bin/env forksync run-all --escalate >> ~/.local/state/forksync/cron.log 2>&1
```

## macOS `launchd`

Place a plist in `~/Library/LaunchAgents/io.forksync.daily.plist` invoking `forksync run-all --escalate` via `StartCalendarInterval` and load it with `launchctl bootstrap gui/$(id -u) ...`.

## GitHub Actions (Headless Clean Fast-Path or CI Escalator)

```yaml
name: Fork Sync
on:
  schedule:
    - cron: "17 2 * * *"
  workflow_dispatch:

jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - name: Run forksync
        run: |
          git config --global user.name "github-actions[bot]"
          git config --global user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git clone --depth 1 https://github.com/Laokashouji/forksync.git /tmp/forksync
          node /tmp/forksync/bin/forksync.mjs run --repo "$GITHUB_WORKSPACE"
```
