# Pi Agent Sandbox (`sbx` + Rex + Mobile Web PWA)

Local v3 Docker Sandbox kit ([agents.yaml](agents/agents.yaml) + [agents.dockerfile](agents/agents.dockerfile)) on `docker.io/sbx/shell:latest` with latest Node (`node:trixie-slim`), **`pi`**, **`pi-env`** + **`pi-web-access-mcp`**, and **Rex Server** (`--channel preview`), plus a phone-first **PWA web chat UI** ([web/](web/)) hosted on this MacBook using **Node 24** and **`@earendil-works/pi-durable`**.

## Mobile Web Chat PWA (`./sbx-web`)

Control `sbx` sandboxes from your iPhone (Home Screen PWA) or browser without typing CLI commands:

```bash
# One-time: store host DEEPSEEK_API_KEY in macOS Keychain (and optionally sync to sbx secret)
./sbx-web setup-keys

# Start the local Node 24 server on http://127.0.0.1:4321
./sbx-web start

# Expose privately to your Tailnet over HTTPS (requires macOS Tailscale app / tailscale up)
./sbx-web serve on
./sbx-web status

# Optional: keep sbx-web running automatically across logins/reboots
./sbx-web install-launchd
```

Open the Tailscale HTTPS URL in iPhone Safari → **Share → Add to Home Screen**.

* **Durable host runtime (`@earendil-works/pi-durable` + `@earendil-works/pi-env`):** conversations, streaming partials, tool slots, inbox queue, compaction, and token/cost usage persist on the MacBook in `~/.cache/sbx-web/durable.sqlite` (with sandbox/session metadata & logs in `~/.cache/sbx-web/host.sqlite` and media in `~/.cache/sbx-web/media/`). Turns survive phone lock, server restarts, and Mac sleep, and stopped-VM history loads instantaneously. Untrusted coding and web-access tools (`bash`, `read`, `write`, `edit`, `web_search`, `fetch_content`, `get_search_content`, `source_check` via `pi-web-access-mcp`) execute inside each isolated microVM over a persistent SSH stdio `pi-env` daemon (pre-baked at `/usr/local/bin/pi-env`, with automatic deployment fallback into `~/.local/share/pi/tools/pi-env` for legacy sandboxes).
* **Multi-session threads, live steering/queueing & context controls:** run multiple isolated conversation threads per sandbox, queue follow-ups or send mid-turn steers while a turn is busy (with one-tap withdrawal and idempotent mobile retries), tap **Continue** after transient failures, and trigger manual **Compact** or **Reset** with live token/cost tracking.
* **Specialized sandbox profiles (`coding`, `research`, `family`):** pick a sandbox type right in the **+ New** sheet (or via `./sbx-rex up <name> --profile <id>`). Each profile layers a v3 `sbx` mixin kit from [kits/](kits/) onto the base [agents/](agents/) image with role-specific `AGENTS.md` instructions, `pi` skills, starter workspace folders, network allowlist additions, and sensible workspace/model defaults.
* **Create sandboxes** from `~/code` repos (`--clone`, bind mount, or `--ro` read-only) or empty workspaces running **`pi`**, with live creation progress and log streaming.
* **Two-way inline images:** attach photos or screenshots from your phone (uploaded to `/tmp/sbx-uploads/` in the sandbox), and view sandbox-generated charts, plots, or screenshots inline with tap-to-zoom.
* **Remote Web Previews (`/preview/<sandbox>/<port>/`):** open web servers running inside any sandbox directly from your phone over your existing Tailscale HTTPS URL. `http://localhost:<port>` links in chat automatically become 1-tap preview links (with auto-published ports via `sbx port publish`, WebSocket upgrade support, and VM keepalive), plus a **Web** drawer to discover listening ports, publish/unpublish ports, or toggle keepalive.
* **Diff & Git drawer:** inspect `git status`, commits ahead, colored unified `git diff`, and tap **Fetch to Mac** (`git fetch sandbox-<name>`) for `--clone` sandboxes.
* **Logs & Shell drawer:** inspect raw stderr/logs or run quick one-off shell commands inside the sandbox.
* **GitHub (`git` + `gh`):** run `./sbx-rex setup-github` once to bind the host `gh` token via `sbx secret` (never stored inside the VM). `./sbx-rex up` automatically syncs your host `git` `user.name`/`user.email`, rewrites `git@github.com:` remotes to HTTPS for `sbx` proxy auth, and runs `gh auth setup-git` (works across Rex, SSH, and `sbx-web`).
* **Local Unsloth Studio inference:** run `./sbx-rex setup-unsloth` once to save `~/.cache/sbx-rex/unsloth.key` on the host and bind `UNSLOTH_API_KEY` in `sbx secret` (never inside the VM). `sbx-web` calls local Unsloth Studio directly at `http://127.0.0.1:8888/v1`, surfaces local models as quick-pick chips, and **auto-loads** models on demand before each request (including resumed turns). Interactive `pi` CLI inside Rex continues syncing `~/.pi/agent/models.json` via `http://host.docker.internal:8888/v1`.

## Specialized Sandbox Profiles (`kits/`)

Profiles live under [kits/](kits/) as composable `sbx` v3 mixin kits (`kind: mixin`) paired with `profile.json` metadata (auto-discovered by both `./sbx-rex` and `sbx-web`):

| Profile (`--profile`) | Best for | Defaults & Extras |
|---|---|---|
| **`coding`** | Autonomous software engineering on repos | `--clone` repo, `deepseek-flash`, `code-review` skill, package registry allowlists |
| **`research`** | Deep web investigation, fact-checking, data analysis | Empty workspace (or `--ro` repo), `deepseek-v4-pro`, `deep-investigation` skill, `sbx-chart` SVG chart CLI, `reports/`/`sources/`/`charts/` folders |
| **`family`** | Everyday family assistant (meals, trips, shopping, school, photos) | Empty household workspace, `deepseek-flash`, plain jargon-free tone, `family-planner` skill, `lists/`/`plans/`/`recipes/`/`notes/` folders |

To add another specialized sandbox type, add a new directory under `kits/<name>/` with `<name>.yaml` (`kind: mixin`), `<name>.dockerfile`, and `profile.json`.

## CLI / Rex Workflow (`./sbx-rex`)

```bash
# List available specialized profiles
./sbx-rex profiles

# Spawn specialized sandboxes
./sbx-rex up my-task /path/to/repo --profile coding --clone
./sbx-rex up market-scan --profile research
./sbx-rex up audit-repo /path/to/repo --profile research --ro
./sbx-rex up home-helper --profile family

# Compose additional custom mixin kits
./sbx-rex up custom-box --profile coding --kit ./path/to/extra-mixin

# Open a session on this Mac attached to the sandbox (visible from iOS / remote via Tailscale)
./sbx-rex open my-task
./sbx-rex open my-task pi --model deepseek/deepseek-v4-pro   # or launch pi directly

# Pull commits back from a --clone sandbox
git fetch sandbox-my-task

# Tear down (stops keepalive + caffeinate, removes sandbox and Rex host)
./sbx-rex down my-task
```

## Access Modes

* **Mobile PWA (Tailscale Serve):** `./sbx-web start --serve` exposes the Node 24 PWA over HTTPS on your Tailnet (`tailscale serve`). Sandboxes stay off Tailscale and credentials stay host-side (macOS Keychain / `sbx secret`).
* **Local (Rex for Mac):** connect directly to `ssh://<name>.sbx` via **Settings → Remote Hosts**, or run `rex -S <name> ls`.
* **Remote Terminal (Rex Tailscale):** in Rex on iOS or another Mac, add **`https://<your-rex-node>.<your-tailnet>.ts.net`** (this Mac's built-in Rex Tailscale node). Any `./sbx-rex open <name>` session shows up there directly, and `caffeinate -s` keeps the Mac awake on AC power while a sandbox keepalive is active.
