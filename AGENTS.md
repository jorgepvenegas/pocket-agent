# AGENTS.md

Context for coding agents iterating on this repo.

## Goal & Architecture

Run unattended autonomous coding agents (**`agy`**, **`omp`**, **`pi`**) inside isolated local microVMs on Apple Silicon macOS 26 using **Docker Sandboxes (`sbx`)**, accessed via **Rex**:

* **Local (Mac):** `sbx setup ssh` exposes every sandbox at `ssh://<name>.sbx` (no port forwarding, no `--allow-anonymous`, auto-wakes stopped VMs). Registered in `rex hosts` per sandbox.
* **Remote (iPhone / other Macs):** Connect Rex to this MacBook's built-in Rex Tailscale node (`https://pro-rex.tail76a656.ts.net`), then enter sandboxes via `ssh <name>.sbx` or `./sbx-rex open <name>`.
* **Security boundary:** Sandboxes intentionally do **not** run Tailscale. Outbound traffic goes through `sbx`'s egress proxy, and API credentials stay on the host via `sbx secret` placeholder injection.

## Repository Layout

* `agents/agents.yaml` — `sbx` v3 workload kit descriptor (`# syntax=docker/sandbox-kit:3`, `kind: workload`, `com.docker.sandbox/sbx@1`, runtime network allowlist).
* `agents/agents.dockerfile` — Unified image built on `docker.io/sbx/shell:latest`:
  * Latest Node copied from `docker.io/library/node:trixie-slim` (with `libatomic1` + `unzip`)
  * `pi` (`@earendil-works/pi-coding-agent@latest`) + `npm:pi-web-access` (preinstalled as `agent` for keyless web search & page fetch)
  * `omp` (`https://omp.sh/install`, `--binary` → `/usr/local/bin/omp`)
  * `agy` (`https://antigravity.google/cli/install.sh` → `/usr/local/bin/agy`)
  * `rex` (`https://pkgs.superlogical.com/rex/install.sh`, `--tarball --channel preview` → `/usr/local/bin/rex` + `rex-net-tailscale`)
* `sbx-rex` — Host lifecycle wrapper (`up`, `open`, `keepalive`, `down`, `setup-github`, `sync-git`, `setup-unsloth`, `sync-unsloth`).
* `sbx-web` — Host wrapper for the mobile web chat PWA (`start`, `stop`, `restart`, `status`, `logs`, `serve`, `install-launchd`).
* `web/` — Bun + SQLite (`bun:sqlite`) HTTP/SSE backend and vanilla mobile-first PWA frontend (`web/src/{server,db,sbx,runner,unsloth,media}.ts`, `web/src/adapters/{pi,omp,agy}.ts`, `web/public/*`, `web/test/adapters.test.ts`). Persists state outside the repo at `~/.cache/sbx-web/state.db` and media at `~/.cache/sbx-web/media/`.
* `README.md` — Short operator quick-reference.

## Host Prerequisites & Current State

* **Buildx:** Local v3 kit builds require a `docker-container` Buildx driver (currently configured as `sbx-builder`, set active). The default `docker` driver fails with `OCI exporter is not supported`.
* **SSH:** `sbx setup ssh` manages `~/.ssh/config` for `*.sbx` via `sandboxd.sock`.
* **Secrets:** GitHub (`github` service secret via `./sbx-rex setup-github`, dynamically resolved via `/opt/homebrew/bin/gh auth token`), DeepSeek (`DEEPSEEK_API_KEY` for `api.deepseek.com`), and local Unsloth Studio (`UNSLOTH_API_KEY` for `host.docker.internal, localhost`, with `sbx settings set secret.allowPlaintextHTTP localhost`) are configured in `sbx secret`. Never hardcode or copy raw secrets into the repo or sandbox filesystem—always use `sbx secret` (and host-only `~/.cache/sbx-rex/unsloth.key` for host-side `sbx-web` / `sbx-rex` Unsloth API calls). `./sbx-rex up` (and `sync-git`) syncs host git `user.name`/`user.email`, rewrites `git@github.com:` / `ssh://git@github.com/` to `https://github.com/`, and configures `gh auth setup-git` so SSH-origin repos work over HTTPS proxy auth without exposing host SSH keys.
* **Rex Tailscale:** The Mac's Rex server already runs built-in Tailscale (`https://pro-rex.tail76a656.ts.net`); the standalone macOS Tailscale app does not need to be running on the host.

## Known Gotchas (Already Solved — Don't Regress)

1. **Base image auth:** `dhi.io/sbx-templates:shell-docker` requires DHI registry auth; keep `FROM docker.io/sbx/shell:latest`.
2. **Kit schema (`3.0.0-m.14`):** `providesCommands` is rejected by the `docker/sandbox-kit:3` frontend—do not add it.
3. **Node version & `pi`:** `docker.io/sbx/shell:latest` ships Node 20, which forces `pi` onto `legacy-node20` (`0.74.2`). Keep the `node:trixie-slim` multi-stage copy + `libatomic1` so `@earendil-works/pi-coding-agent@latest` (`1.12.0+`, requires Node `>=22.19.0`) installs.
4. **Rex strips process env:** Rex Server launches shells with a clean login env, dropping `sbx`'s `HTTPS_PROXY`, CA cert vars, and `*_API_KEY` placeholders. `sbx-rex up` dumps them into `/etc/sandbox-persistent.sh` (owned by `agent:agent`, sourced via `/etc/profile.d/sandbox-persistent.sh` and `BASH_ENV`) so every Rex and SSH shell inherits them.
5. **30s VM auto-stop & Mac sleep:** `sandboxd` auto-stops a microVM 30s after the last `sbx`/`ssh` session disconnects, and this MacBook has aggressive idle sleep. `sbx-rex up` starts a detached `caffeinate -s sbx exec --no-progress <name> sleep infinity` (PID in `~/.cache/sbx-rex/<name>.pid`); `sbx-rex down` tears it down.
6. **Rex CLI syntax:** Use `rex version` (not `--version`), `rex hosts remove` (not `rm`), and `jq '.sessions[0]'` for `rex ls --json` (returns an object, not a bare array).
7. **Non-interactive CLI checks:** Commands like `omp --list-models` may hang/open TUI without stdin; always guard smoke tests with `timeout` and `< /dev/null`.
8. **`agy` print flag syntax:** `agy -p` consumes the next token as its prompt value (`-p="$PROMPT"`), so flags like `--dangerously-skip-permissions` and `--output-format stream-json` must come before `-p="$PROMPT"`.
9. **Local Unsloth Studio (`http://host.docker.internal:8888`) & `sbx secret`:** By default `sbx` only injects custom secrets over HTTPS (`secret.allowPlaintextHTTP=none`). Keep `sbx settings set secret.allowPlaintextHTTP localhost` enabled so `UNSLOTH_API_KEY` is injected on `http://host.docker.internal:8888`. Also note `pi` uses `"apiKey": "$UNSLOTH_API_KEY"` in `~/.pi/agent/models.json`, while `omp` uses plain `apiKey: UNSLOTH_API_KEY` (no `$`) in `~/.omp/agent/models.yml`.

## Common Verification Commands

```bash
# Run web adapter/server unit tests
cd web && bun test

# Start/check/stop the mobile web chat PWA
./sbx-web start && ./sbx-web status && ./sbx-web stop

# Create/test a sandbox from the local kit
./sbx-rex up test-box

# Verify binaries + DeepSeek proxy auth inside an SSH/Rex shell
ssh test-box.sbx 'node -v && pi --version && omp --version && agy --version && rex version && curl -fsS -H "Authorization: Bearer $DEEPSEEK_API_KEY" https://api.deepseek.com/models | jq -r ".data[0].id"'

# Clean up
./sbx-rex down test-box
```

## Working Style

* Keep responses concise.
* Commit changes in git (`main`) as you iterate.
