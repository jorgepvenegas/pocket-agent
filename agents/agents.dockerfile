# syntax=docker/dockerfile:1
FROM docker.io/library/node:trixie-slim AS node

FROM docker.io/sbx/shell:latest

ARG TARGETARCH

USER root

# Install latest Node from official node:trixie-slim image
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN export HOME=/root \
 && apt-get update && apt-get install -y --no-install-recommends libatomic1 unzip && rm -rf /var/lib/apt/lists/* \
 && ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && if [ -f /usr/local/lib/node_modules/corepack/dist/corepack.js ]; then \
      ln -sf /usr/local/lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack; \
    fi

# Install pi CLI (for interactive Rex sessions), pi-web-access-mcp (for host pi-durable MCP tools),
# and pre-bake the architecture-matched pi-env daemon binary to /usr/local/bin/pi-env.
RUN export HOME=/root \
 && npm install -g @earendil-works/pi-coding-agent@latest pi-web-access \
 && mkdir -p /tmp/pi-env-pkg \
 && npm --prefix /tmp/pi-env-pkg install --no-save @earendil-works/pi-env@1.12.0 \
 && ARCH="${TARGETARCH:-$(uname -m)}" \
 && case "$ARCH" in \
      arm64|aarch64) PI_ENV_ARCH="arm64" ;; \
      amd64|x86_64|x64) PI_ENV_ARCH="x64" ;; \
      *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;; \
    esac \
 && cp "/tmp/pi-env-pkg/node_modules/@earendil-works/pi-env/bin/pi-env-linux-${PI_ENV_ARCH}/pi-env" /usr/local/bin/pi-env \
 && chmod 0755 /usr/local/bin/pi-env \
 && rm -rf /tmp/pi-env-pkg /root/.npm /root/.cache /root/.config /root/.local

# Install Rex server + network helpers (rex-net-tailscale, rex-net-pair)
RUN export HOME=/root \
 && curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh -s -- --tarball --channel preview \
 && chmod 0755 /usr/local/bin/rex \
 && node -v && pi --version && rex version \
 && test -x /usr/local/bin/pi-env && command -v pi-web-access-mcp

USER agent
WORKDIR /home/agent/workspace

# Preinstall keyless web search & page fetch extension for interactive pi CLI
RUN pi install npm:pi-web-access \
 && rm -rf /home/agent/.npm /home/agent/.cache \
 && pi list

ENTRYPOINT ["bash"]
CMD ["-l"]
