# Unified Agent Sandbox (`sbx` + Rex + Tailscale)

Local v3 Docker Sandbox kit ([agents.yaml](agents/agents.yaml) + [agents.dockerfile](agents/agents.dockerfile)) on `docker.io/sbx/shell:latest` with latest Node (`node:trixie-slim`), **`agy`**, **`omp`**, **`pi`**, and **Rex Server** (`--channel preview`).

## Workflow

```bash
# Spawn sandbox (private git clone recommended for unattended parallel runs)
./sbx-rex up my-task /path/to/repo --clone

# Open a session on this Mac attached to the sandbox (visible from iOS / remote via Tailscale)
./sbx-rex open my-task
./sbx-rex open my-task omp --model deepseek-v4-pro   # or launch an agent directly

# Pull commits back from a --clone sandbox
git fetch sandbox-my-task

# Tear down (stops keepalive + caffeinate, removes sandbox and Rex host)
./sbx-rex down my-task
```

## Access Modes

* **Local (Rex for Mac):** connect directly to `ssh://<name>.sbx` via **Settings → Remote Hosts**, or run `rex -S <name> ls`.
* **Remote (Tailscale via MacBook):** in Rex on iOS or another Mac, add **`https://pro-rex.tail76a656.ts.net`** (this Mac's built-in Rex Tailscale node—no Tailscale needed inside sandboxes). Any `./sbx-rex open <name>` session shows up there directly, and `caffeinate -s` keeps the Mac awake on AC power while a sandbox keepalive is active.
