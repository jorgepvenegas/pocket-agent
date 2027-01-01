# Unified Agent Sandbox (`sbx` + Rex + Mobile Web PWA)

Local v3 Docker Sandbox kit ([agents.yaml](agents/agents.yaml) + [agents.dockerfile](agents/agents.dockerfile)) on `docker.io/sbx/shell:latest` with latest Node (`node:trixie-slim`), **`agy`**, **`omp`**, **`pi`**, and **Rex Server** (`--channel preview`), plus a phone-first **PWA web chat UI** ([web/](web/)) hosted on this MacBook.

## Mobile Web Chat PWA (`./sbx-web`)

Control `sbx` sandboxes from your iPhone (Home Screen PWA) or browser without typing CLI commands:

```bash
# Start the local Bun server on http://127.0.0.1:4321
./sbx-web start

# Expose privately to your Tailnet over HTTPS (requires macOS Tailscale app / tailscale up)
./sbx-web serve on
./sbx-web status

# Optional: keep sbx-web running automatically across logins/reboots
./sbx-web install-launchd
```

Open the Tailscale HTTPS URL in iPhone Safari → **Share → Add to Home Screen**.

* **Create sandboxes** from `~/code` repos (`--clone` or bind mount) or empty workspaces, choosing **`pi`**, **`omp`**, or **`agy`**.
* **Disconnect-safe streaming:** agent runs live on the MacBook and persist to `~/.cache/sbx-web/state.db`, so locking your phone never interrupts a turn.
* **Diff & Git drawer:** inspect `git status`, commits ahead, colored unified `git diff`, and tap **Fetch to Mac** (`git fetch sandbox-<name>`) for `--clone` sandboxes.
* **Logs & Shell drawer:** inspect raw stderr/logs or run quick one-off shell commands inside the sandbox.
* **GitHub (`git` + `gh`):** run `./sbx-rex setup-github` once to bind the host `gh` token via `sbx secret` (never stored inside the VM). `./sbx-rex up` automatically syncs your host `git` `user.name`/`user.email`, rewrites `git@github.com:` remotes to HTTPS for `sbx` proxy auth, and runs `gh auth setup-git` (works across Rex, SSH, and `sbx-web`).
* **Local Unsloth Studio inference (`pi` & `omp`):** run `./sbx-rex setup-unsloth` once to store a host-side `UNSLOTH_API_KEY` in `sbx secret` (never inside the VM). Local Unsloth models on `127.0.0.1:8888` appear as quick-pick chips in `sbx-web` (for `pi` and `omp`), auto-sync into `~/.pi/agent/models.json` and `~/.omp/agent/models.yml` pointing at `http://host.docker.internal:8888/v1`, and **auto-load** on demand when you send a prompt. Both `pi` (via preinstalled `pi-web-access`) and `omp` (built-in `web_search`) support keyless web search out of the box.

## CLI / Rex Workflow (`./sbx-rex`)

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

* **Mobile PWA (Tailscale Serve):** `./sbx-web start --serve` exposes the Bun PWA over HTTPS on your Tailnet (`tailscale serve`). Sandboxes stay off Tailscale and credentials stay host-side via `sbx secret`.
* **Local (Rex for Mac):** connect directly to `ssh://<name>.sbx` via **Settings → Remote Hosts**, or run `rex -S <name> ls`.
* **Remote Terminal (Rex Tailscale):** in Rex on iOS or another Mac, add **`https://pro-rex.tail76a656.ts.net`** (this Mac's built-in Rex Tailscale node). Any `./sbx-rex open <name>` session shows up there directly, and `caffeinate -s` keeps the Mac awake on AC power while a sandbox keepalive is active.
