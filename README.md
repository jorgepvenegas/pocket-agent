# Unified Agent Sandbox (`sbx` + Rex)

Local v3 Docker Sandbox kit ([agents.yaml](agents/agents.yaml) + [agents.dockerfile](agents/agents.dockerfile)) on `docker.io/sbx/shell:latest` with latest Node (`node:trixie-slim`), **`agy`**, **`omp`**, **`pi`**, and **Rex Server** (`--channel preview`, includes `rex-net-tailscale`).

## Local Rex Connection (`ssh://<name>.sbx`)

Uses `sbx setup ssh` (no ports, no `--allow-anonymous`, auto-wakes stopped sandboxes) plus a local keepalive so unattended agents keep running after Rex disconnects (`sbx` otherwise auto-stops idle VMs after 30s).

```bash
# Spawn sandbox, sync sbx proxy/secret env, register ssh://<name>.sbx, and keep VM awake
./sbx-rex up agents-local                     # no bind mount
./sbx-rex up my-task /path/to/repo --clone    # private git clone (recommended)

# Use from Rex for Mac (select host in sidebar) or CLI
rex -S agents-local ls

# Pull commits back from a --clone sandbox
git fetch sandbox-my-task

# Tear down (stops keepalive, removes sandbox + Rex host)
./sbx-rex down agents-local
```
