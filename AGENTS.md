# AGENTS.md

Context for coding agents iterating on this repo.

## Goal & Architecture

Run unattended autonomous **`pi`** coding agent runs inside isolated local microVMs on Apple Silicon macOS 26 using **Docker Sandboxes (`sbx`)**, accessed via **Rex**:

* **Local (Mac):** `sbx setup ssh` exposes every sandbox at `ssh://<name>.sbx` (no port forwarding, no `--allow-anonymous`, auto-wakes stopped VMs). Registered in `rex hosts` per sandbox.
* **Remote (iPhone / other Macs):** Connect Rex to this MacBook's built-in Rex Tailscale node (`https://<your-rex-node>.<your-tailnet>.ts.net`), then enter sandboxes via `ssh <name>.sbx` or `./sbx-rex open <name>`.
* **Security boundary:** Sandboxes intentionally do **not** run Tailscale. Outbound traffic goes through `sbx`'s egress proxy. For `sbx-web`, LLM calls run on the host via `@earendil-works/pi-durable` (with host Keychain / Unsloth keys) while untrusted tools execute strictly inside the isolated microVM over `@earendil-works/pi-env` (persistent SSH stdio daemon); `sbx secret` continues handling `GH_TOKEN` and interactive Rex `pi` CLI API placeholders.

## Repository Layout

* `agents/agents.yaml` — `sbx` v3 base workload kit descriptor (`# syntax=docker/sandbox-kit:3`, `kind: workload`, `com.docker.sandbox/sbx@1`, runtime network allowlist).
* `agents/agents.dockerfile` — Base image built on `docker.io/sbx/shell:latest`:
  * Latest Node copied from `docker.io/library/node:trixie-slim` (with `libatomic1` + `unzip`)
  * `pi` (`@earendil-works/pi-coding-agent@latest`), `pi-web-access` (`/usr/local/bin/pi-web-access-mcp` for host `pi-durable` MCP web tools + `pi install npm:pi-web-access` as `agent` for interactive CLI), and pre-baked `/usr/local/bin/pi-env` (`@earendil-works/pi-env@1.12.0` Linux daemon binary; `SandboxEnvPool` also auto-deploys `pi-env` into `~/.local/share/pi/tools/pi-env` on first connect for legacy sandboxes)
  * `rex` (`https://pkgs.superlogical.com/rex/install.sh`, `--tarball --channel preview` → `/usr/local/bin/rex` + `rex-net-tailscale`)
* `kits/<id>/` — Composable `sbx` v3 **mixin kits** (`kind: mixin`, currently `coding`, `research`, `family`). Each folder holds `<id>.yaml`, `<id>.dockerfile` (`FROM scratch` overlay staging skills under `/usr/local/share/sbx-profiles/<id>/skills/` and optional helper scripts under `/usr/local/bin/`), and `profile.json` metadata auto-discovered by both `sbx-rex` and `sbx-web`.
* `sbx-rex` — Host lifecycle wrapper (`up` with `--profile`/`--kit`/`--clone`/`--ro`, `profiles`, `open`, `keepalive`, `down`, `setup-github`, `sync-git`, `setup-unsloth`, `sync-unsloth`).
* `sbx-web` — Host wrapper for the Node 24 (`>=22.19`) mobile web chat PWA (`build`, `start`, `stop`, `restart`, `status`, `logs`, `serve`, `setup-keys`, `install-launchd`, `uninstall-launchd`).
* `web/` — Node 24 (`node:http`, `node:sqlite`, `node:test`) backend powered by `@earendil-works/pi-durable` + `@earendil-works/pi-env` + `@earendil-works/pi-mcp` (`pi-web-access-mcp`) and SolidJS 1.9 + Tailwind CSS v4 + shadcn/Kobalte mobile-first PWA frontend under `web/ui/` built by Vite into `web/dist/` (with PWA icons, manifest, and service worker in `web/public/`) (`web/src/{server,durable,host-db,projection,env-pool,models,secrets,context,profiles,sbx,ports,unsloth,media,types}.ts`, `web/src/extensions/{sbx-context,web-access,unsloth-autoload,orchestrator}.ts`, `web/ui/*`, `web/public/*`, `web/test/{durable,host,orchestrator,ports}.test.ts`). Persists host state outside the repo at `~/.cache/sbx-web/durable.sqlite`, `~/.cache/sbx-web/host.sqlite`, and `~/.cache/sbx-web/media/`.
* `README.md` — Short operator quick-reference.

## Host Prerequisites & Current State

* **Buildx:** Local v3 kit builds require a `docker-container` Buildx driver (currently configured as `sbx-builder`, set active). The default `docker` driver fails with `OCI exporter is not supported`.
* **SSH:** `sbx setup ssh` manages `~/.ssh/config` for `*.sbx` via `sandboxd.sock`.
* **Node 24:** Host `sbx-web` requires Node.js `>=22.19` (Node 24 recommended for native TypeScript execution, `node:sqlite`, and `node:test`).
* **Secrets:** Host-side `sbx-web` LLM keys are configured via `./sbx-web setup-keys` (stores `DEEPSEEK_API_KEY` in macOS Keychain under service `sbx-web`, or `~/.cache/sbx-web/keys.json` fallback) and reuse `~/.cache/sbx-rex/unsloth.key` for local Unsloth Studio (`http://127.0.0.1:8888/v1`). Inside sandboxes, `sbx secret` continues handling GitHub (`github` service secret via `./sbx-rex setup-github`, dynamically resolved via `/opt/homebrew/bin/gh auth token`) and optional interactive Rex `pi` CLI keys (`DEEPSEEK_API_KEY` for `api.deepseek.com` and `UNSLOTH_API_KEY` for `host.docker.internal, localhost`, with `sbx settings set secret.allowPlaintextHTTP localhost`). Never hardcode or copy raw secrets into the repo or sandbox filesystem. `./sbx-rex up` (and `sync-git`) syncs host git `user.name`/`user.email`, rewrites `git@github.com:` / `ssh://git@github.com/` to `https://github.com/`, and configures `gh auth setup-git` so SSH-origin repos work over HTTPS proxy auth without exposing host SSH keys.
* **Rex Tailscale:** The Mac's Rex server already runs built-in Tailscale (`https://<your-rex-node>.<your-tailnet>.ts.net`); the standalone macOS Tailscale app does not need to be running on the host.

## Known Gotchas (Already Solved — Don't Regress)

1. **Base image auth:** `dhi.io/sbx-templates:shell-docker` requires DHI registry auth; keep `FROM docker.io/sbx/shell:latest`.
2. **Kit schema (`3.0.0-m.14`):** `providesCommands` is rejected by the `docker/sandbox-kit:3` frontend—do not add it.
3. **Node version & `pi`:** `docker.io/sbx/shell:latest` ships Node 20, which forces `pi` onto `legacy-node20` (`0.74.2`). Keep the `node:trixie-slim` multi-stage copy + `libatomic1` so `@earendil-works/pi-coding-agent@latest` (`1.12.0+`, requires Node `>=22.19.0`) installs.
4. **Rex strips process env:** Rex Server launches shells with a clean login env, dropping `sbx`'s `HTTPS_PROXY`, CA cert vars, and `*_API_KEY` placeholders. `sbx-rex up` dumps them into `/etc/sandbox-persistent.sh` (owned by `agent:agent`, sourced via `/etc/profile.d/sandbox-persistent.sh` and `BASH_ENV`) so every Rex and SSH shell inherits them.
5. **30s VM auto-stop & Mac sleep:** `sandboxd` auto-stops a microVM 30s after the last `sbx`/`ssh` session disconnects, and this MacBook has aggressive idle sleep. `sbx-rex up` starts a detached `caffeinate -s sbx exec --no-progress <name> sleep infinity` (PID in `~/.cache/sbx-rex/<name>.pid`); `sbx-rex down` tears it down.
6. **Rex CLI syntax:** Use `rex version` (not `--version`), `rex hosts remove` (not `rm`), and `jq '.sessions[0]'` for `rex ls --json` (returns an object, not a bare array).
7. **Local Unsloth Studio (`http://host.docker.internal:8888`) & `sbx secret`:** By default `sbx` only injects custom secrets over HTTPS (`secret.allowPlaintextHTTP=none`). Keep `sbx settings set secret.allowPlaintextHTTP localhost` enabled so `UNSLOTH_API_KEY` is injected on `http://host.docker.internal:8888`. Also note `pi` uses `"apiKey": "$UNSLOTH_API_KEY"` in `~/.pi/agent/models.json`.
8. **Mixin `agent-context` & `FROM scratch` ownership:** In `sandbox-kit:3`, `kind: mixin` kits must **omit** `filename:` in `com.docker.sandbox/agent-context@1`/`@2` (bare `filename: AGENTS.md` is workload-kit-only; omitting it writes `<workspace-parent>/kits-agent-context/<id>.md` with a lazy pointer in `AGENTS.md`). `sbx-rex up` promotes that `<profile>.md` into `~/.pi/agent/APPEND_SYSTEM.md` so `pi` always loads the role persona upfront on Turn 1. Also never `COPY` into `/home/agent/...` from a `FROM scratch` mixin layer (implicit parent dirs would overlay `/home/agent` as `root:root`); stage skills under `/usr/local/share/sbx-profiles/<id>/skills/` and let `sbx-rex` symlink them into `~/.pi/agent/skills/` as `agent`.

## Common Verification Commands

```bash
# Run web TypeScript check, Vite build, and backend + UI tests
cd web && npm run typecheck && npm run build && npm test && npm run test:ui

# Start/check/stop the mobile web chat PWA
./sbx-web start && ./sbx-web status && ./sbx-web stop

# Create/test a sandbox from the local kit
./sbx-rex up test-box

# Verify binaries + DeepSeek proxy auth inside an SSH/Rex shell
ssh test-box.sbx 'node -v && pi --version && rex version && curl -fsS -H "Authorization: Bearer $DEEPSEEK_API_KEY" https://api.deepseek.com/models | jq -r ".data[0].id"'

# Clean up
./sbx-rex down test-box
```

## Working Style

* Keep responses concise.
* Commit changes in git (`main`) as you iterate.
