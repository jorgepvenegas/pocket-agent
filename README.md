# Unified Agent Sandbox (`sbx`)

Local v3 Docker Sandbox kit ([agents.yaml](agents/agents.yaml) + [agents.dockerfile](agents/agents.dockerfile)) with **`agy`**, **`omp`**, and **`pi`** preinstalled on `docker.io/sbx/shell:latest`.

## Usage

```bash
# Spawn an isolated sandbox on a private git clone of a repo (recommended for unattended runs)
sbx create --clone --name my-task ./agents /path/to/repo

# Or bind-mount a workspace directly
sbx create --name my-task ./agents /path/to/repo

# Attach to shell (run agy, omp, or pi inside)
sbx run --name my-task

# Run an agent non-interactively
sbx exec my-task pi -p "your prompt"
sbx exec my-task omp -p "your prompt"
sbx exec my-task agy --dangerously-skip-permissions

# Pull commits back from a --clone sandbox
git fetch sandbox-my-task

# Tear down
sbx rm my-task
```
