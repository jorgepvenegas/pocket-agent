# syntax=docker/dockerfile:1
FROM docker.io/library/node:trixie-slim AS node

FROM docker.io/sbx/shell:latest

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

# Install pi, omp, and agy
RUN export HOME=/root \
 && npm install -g @earendil-works/pi-coding-agent@latest \
 && curl -fsSL https://omp.sh/install | PI_INSTALL_DIR=/usr/local/bin sh -s -- --binary \
 && curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin \
 && rm -rf /root/.npm /root/.cache /root/.config /root/.local \
 && chmod 0755 /usr/local/bin/agy /usr/local/bin/omp

# Install Rex server + network helpers (rex-net-tailscale, rex-net-pair)
RUN export HOME=/root \
 && curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh -s -- --tarball --channel preview \
 && chmod 0755 /usr/local/bin/rex \
 && node -v && pi --version && omp --version && agy --version && rex version

USER agent
WORKDIR /home/agent/workspace

# Preinstall keyless web search & page fetch extension for pi
RUN pi install npm:pi-web-access \
 && rm -rf /home/agent/.npm /home/agent/.cache \
 && pi list

ENTRYPOINT ["bash"]
CMD ["-l"]
