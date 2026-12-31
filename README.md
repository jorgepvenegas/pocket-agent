# Unified Agent Sandbox (`sbx` + Rex)

Local v3 Docker Sandbox kit ([agents.yaml](agents/agents.yaml) + [agents.dockerfile](agents/agents.dockerfile)) on `docker.io/sbx/shell:latest` with latest Node (`node:trixie-slim`), **`agy`**, **`omp`**, **`pi`**, and **Rex Server** (`--channel preview`, includes `rex-net-tailscale`).

## Local Rex Connection

```bash
# Spawn sandbox, sync sbx proxy/secret env, start Rex on 127.0.0.1:7297, and register host
./sbx-rex up agents-local                          # no bind mount
./sbx-rex up my-task /path/to/repo --clone         # private git clone (recommended)
./sbx-rex up task-2 /path/to/repo --port 7298      # parallel sandbox on another port

# Use from Rex for Mac (select host in sidebar) or CLI
rex -S agents-local ls

# Tear down sandbox + remove host
./sbx-rex down agents-local
```

## Direct `sbx` Usage

```bash
# Isolated private git clone (recommended for unattended parallel runs)
sbx create --clone --name my-task ./agents /path/to/repo
sbx run --name my-task

# Pull commits back from a --clone sandbox
git fetch sandbox-my-task

# Tear down
sbx rm --force my-task
```
