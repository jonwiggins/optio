# Optional offline inputs; defaults retain the upstream base images.
ARG NODE_SLIM_IMAGE=node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
ARG UBUNTU_IMAGE=ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac

ARG AGENT_TOOLCHAIN_IMAGE=

# Replaced with a directory or image containing store/ and pnpm.tgz.
FROM scratch AS pnpm-offline

# ---- MCP bridge build stage ----
# @optio/mcp-bridge is a stdio MCP server that proxies one token-authenticated
# REST API for the agent. It is bundled to one file and baked in at
# /opt/optio/mcp-bridge.js (launched as `node /opt/optio/mcp-bridge.js`).
FROM ${NODE_SLIM_IMAGE} AS node-runtime

FROM node-runtime AS bridge
ARG PNPM_OFFLINE=0
RUN --mount=type=bind,from=pnpm-offline,target=/pnpm-offline \
    if [ "$PNPM_OFFLINE" = "1" ]; then \
      mkdir -p /opt/pnpm \
      && tar -xzf /pnpm-offline/pnpm.tgz -C /opt/pnpm --strip-components=2 \
      && ln -s /opt/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm \
      && ln -s /opt/pnpm/bin/pnpx.cjs /usr/local/bin/pnpx; \
    else npm install -g pnpm@10.34.8; fi
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches/ patches/
COPY packages/mcp-bridge/ packages/mcp-bridge/
RUN --mount=type=bind,from=pnpm-offline,target=/pnpm-offline,rw \
    if [ "$PNPM_OFFLINE" = "1" ]; then \
      pnpm install --frozen-lockfile --ignore-scripts --filter @optio/mcp-bridge \
        --offline --store-dir /pnpm-offline/store; \
    else pnpm install --frozen-lockfile --ignore-scripts --filter @optio/mcp-bridge; fi \
    && pnpm --filter @optio/mcp-bridge build

FROM ${UBUNTU_IMAGE} AS agent-toolchain
ENV DEBIAN_FRONTEND=noninteractive

ARG AGENT_CLIS=all
ARG CLAUDE_CODE_VERSION=2.1.310

# System essentials
# tini: the pods' pid 1 (`exec tini -- sleep infinity` ends every init
# script), so the run supervisors reparented to it are reaped (run protocol).
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    git curl wget jq unzip tmux tini \
    ca-certificates gnupg \
    openssh-client \
    && rm -rf /var/lib/apt/lists/*

# GitHub CLI. The keyring must hold exactly the signing keys GitHub lists in
# https://github.com/cli/cli/blob/trunk/docs/install_linux.md (apt then checks
# every package against it); a rotated key fails the build until it is reviewed.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /tmp/gh.gpg \
    && gpg_home="$(mktemp -d)" \
    && GNUPGHOME="$gpg_home" gpg --show-keys --with-colons /tmp/gh.gpg \
       | awk -F: '$1 == "pub" { p = 1; next } p && $1 == "fpr" { print $10; p = 0 }' | sort > /tmp/gh.fpr \
    && printf '%s\n' 2C6106201985B60E6C7AC87323F3D4EA75716059 7F38BBB59D064DBCB3D84D725612B36462313325 | diff - /tmp/gh.fpr \
    && install -m 0644 /tmp/gh.gpg /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && rm -rf "$gpg_home" /tmp/gh.gpg /tmp/gh.fpr \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
    && apt-get update && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/*

# GitLab CLI. SHA-256s from the release's checksums.txt; a new version needs both.
ARG GLAB_VERSION=1.91.0
RUN ARCH=$(dpkg --print-architecture) \
    && case "$ARCH" in \
        amd64) glab_sha256=8b02efce7e5ac77c371a5dd81cc577f209610ec92149de0f691f2daa774fb3a4 ;; \
        arm64) glab_sha256=22ab99ced64c83dcceef9c18bf31c7f11f90500178c1969df4456c7132ea8b29 ;; \
        *) echo "Unsupported glab architecture: $ARCH" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_${ARCH}.deb" -o /tmp/glab.deb \
    && echo "$glab_sha256  /tmp/glab.deb" | sha256sum -c - \
    && dpkg -i /tmp/glab.deb \
    && rm /tmp/glab.deb

# AWS CLI v2 (used for AWS CodeCommit clone auth via `aws codecommit credential-helper`
# and for `aws codecommit create-pull-request` from agents). AWS publishes a PGP
# signature per archive rather than checksums: these SHA-256s are of the
# versioned archives whose .sig verified against the AWS CLI Team key
# FB5D B77F D5C1 18B8 0511 ADA8 A631 0ACC 4672 475C (the AWS CLI install guide).
ARG AWS_CLI_VERSION=2.43.3
RUN ARCH_RAW=$(dpkg --print-architecture) \
    && case "$ARCH_RAW" in \
         amd64) AWS_ARCH=x86_64 aws_sha256=9308a3d27aa5f34985ed59ff79bfd29b5378d407eee9d507f86e8f8da5a17919 ;; \
         arm64) AWS_ARCH=aarch64 aws_sha256=e73c277e4e1f3e374092915ab9eaff6622578fae64ea4bb27dbdf073acf20ca7 ;; \
         *) echo "Unsupported arch: $ARCH_RAW" && exit 1 ;; \
       esac \
    && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${AWS_ARCH}-${AWS_CLI_VERSION}.zip" -o /tmp/awscliv2.zip \
    && echo "$aws_sha256  /tmp/awscliv2.zip" | sha256sum -c - \
    && unzip -q /tmp/awscliv2.zip -d /tmp \
    && /tmp/aws/install \
    && rm -rf /tmp/awscliv2.zip /tmp/aws

# Node.js 26.13.1, including the November 2026 security fixes.
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

ARG NPM_VERSION=12.2.1
RUN npm install -g npm@"${NPM_VERSION}"

# Verify Node ships OpenSSL >= 3.5 for post-quantum TLS (X25519MLKEM768)
RUN node -e 'const [maj,min] = process.versions.openssl.split(".").map(Number); if (maj < 3 || (maj === 3 && min < 5)) { console.error("OpenSSL " + process.versions.openssl + " too old; need >= 3.5"); process.exit(1); }'

# Corepack is no longer bundled with Node. Keep project-aware pnpm/Yarn
# selection for repositories that declare their own packageManager.
RUN npm install -g corepack@0.36.0 \
    && corepack enable \
    && corepack prepare pnpm@10.34.8 --activate

# Claude Code security fixes, validated with the native exec smoke.
RUN case ",${AGENT_CLIS}," in *,all,*|*,claude-code,*) npm install -g --allow-scripts=@anthropic-ai/claude-code "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" ;; esac

# OpenAI Codex CLI. The entrypoint runs `codex exec
# --dangerously-bypass-approvals-and-sandbox` (the pod is the sandbox; the
# older `--full-auto` is gone from 0.162+): fail the build, not every run, if
# the Codex this image gets no longer takes it.
RUN case ",${AGENT_CLIS}," in *,all,*|*,codex,*) npm install -g @openai/codex \
    && codex exec --help | grep -q -- --dangerously-bypass-approvals-and-sandbox ;; esac

# Pi: native JSONL + MCP protocol used by the Pi adapter.
ARG PI_VERSION=1.4.0
COPY images/pi/package.json images/pi/package-lock.json /opt/optio/pi/
RUN case ",${AGENT_CLIS}," in *,all,*|*,pi,*) \
    if [ "$PI_VERSION" = "1.4.0" ]; then \
      npm ci --prefix /opt/optio/pi --omit=dev --ignore-scripts --no-audit --no-fund; \
    else \
      npm install --prefix /opt/optio/pi --omit=dev --ignore-scripts --no-audit --no-fund "@earendil-works/pi-coding-agent@${PI_VERSION}"; \
    fi \
    && ln -s /opt/optio/pi/node_modules/.bin/pi /usr/local/bin/pi \
    && pi --version ;; esac

# GitHub Copilot CLI (pinned + best-effort — package may be temporarily unavailable)
RUN case ",${AGENT_CLIS}," in *,all,*|*,copilot,*) npm install -g @github/copilot@1.0.103 || echo "WARN: @github/copilot install failed; copilot agent will not be available in this image" ;; esac

# OpenCode CLI (experimental).
# PINNED to work around the same Bun regression as Claude Code above.
# opencode ships as a Bun-compiled single-file binary. 1.14.20 is the last release
# built with Bun 1.3.11; starting at 1.14.21 it is built with Bun >= 1.3.13, which
# segfaults ("embedder failed to suspend thread ... for TLC") when launched via
# `docker exec` / `kubectl exec` (not PID 1) on Linux kernel >= 7.0 — the config
# Optio always runs agents in.
# Upstream regression: https://github.com/oven-sh/bun/issues/31832 (Bun 1.3.12-1.3.14).
# TODO(#566): bump back to latest once upstream Bun ships a fix and opencode adopts it.
# The default ("script") fetches the release archive https://opencode.ai/install
# would pick on a glibc host with AVX2, and checks it: OpenCode publishes no
# checksums, so these SHA-256s are the digests GitHub records for the release
# assets (matching the archives as downloaded); a new version needs both.
# Best-effort: let the build succeed even when the upstream is briefly
# unavailable (matches the @github/copilot and openclaw fallbacks); a
# checksum mismatch leaves opencode out the same way.
ARG OPENCODE_INSTALL_METHOD=script
ARG OPENCODE_VERSION=1.14.20
RUN case ",${AGENT_CLIS}," in *,all,*|*,opencode,*) if [ "$OPENCODE_INSTALL_METHOD" = npm ]; then npm install -g "opencode-ai@${OPENCODE_VERSION}"; else (case "$(dpkg --print-architecture)" in \
      amd64) oc_arch=x64 oc_sha256=1707133022382ea8c8cc5bc47ab1db52fa206bd9baf8d3ad4d862b489dbb448f ;; \
      arm64) oc_arch=arm64 oc_sha256=3ca509044e06b8e7dacf08de735addee400788f80729c333fbf4581d0f77b4d3 ;; \
      *) false ;; \
    esac \
  && curl -fsSL "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-${oc_arch}.tar.gz" -o /tmp/opencode.tar.gz \
  && echo "$oc_sha256  /tmp/opencode.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/opencode.tar.gz -C /usr/local/bin opencode \
  && chmod 755 /usr/local/bin/opencode \
  && rm /tmp/opencode.tar.gz) \
  || echo "WARN: opencode install failed; opencode agent will not be available in this image"; fi ;; esac

# Google Gemini CLI
RUN case ",${AGENT_CLIS}," in *,all,*|*,gemini,*) npm install -g --allow-scripts=@github/keytar,node-pty @google/gemini-cli ;; esac

# OpenClaw CLI with an audited, reproducible dependency tree.
COPY images/openclaw/package.json images/openclaw/package-lock.json /opt/optio/openclaw/
RUN case ",${AGENT_CLIS}," in *,all,*|*,openclaw,*) npm ci --prefix /opt/optio/openclaw --omit=dev --no-audit --no-fund --strict-allow-scripts \
    && ln -s /opt/optio/openclaw/node_modules/.bin/openclaw /usr/local/bin/openclaw ;; esac

# Cursor CLI (cursor-agent). The install script drops a versioned payload under
# ~/.local/share/cursor-agent with a ~/.local/bin/cursor-agent symlink; relocate
# it to /opt so the non-root agent user can run it. Best-effort like the other
# non-npm installs — cursor.com is a single point of failure for the script.
RUN case ",${AGENT_CLIS}," in *,all,*|*,cursor,*) (curl -fsS https://cursor.com/install | bash \
  && CURSOR_BIN="$(readlink -f /root/.local/bin/cursor-agent)" \
  && mkdir -p /opt/cursor-agent \
  && cp -a "$(dirname "$CURSOR_BIN")/." /opt/cursor-agent/ \
  && ln -sf /opt/cursor-agent/cursor-agent /usr/local/bin/cursor-agent \
  && rm -rf /root/.local/share/cursor-agent /root/.local/bin/cursor-agent) \
  || echo "WARN: cursor-agent install failed; cursor agent will not be available in this image" ;; esac

# Optional MCP binaries for connections that must start without downloads.
ARG PREINSTALL_MCP_SERVERS=0
COPY scripts/check-preinstalled-mcp.mjs /opt/optio/check-preinstalled-mcp.mjs
RUN if [ "$PREINSTALL_MCP_SERVERS" = 1 ]; then \
    npm install -g @modelcontextprotocol/server-filesystem@2.0.1 \
    && node /opt/optio/check-preinstalled-mcp.mjs; fi
ENV OPTIO_MCP_PREINSTALLED=${PREINSTALL_MCP_SERVERS}

# Python 3 (minimal — needed for setup file injection)
RUN apt-get update && apt-get install -y python3 \
    && rm -rf /var/lib/apt/lists/*

# npm's bundled dependencies need fixes newer than its release lock.
RUN npm install --prefix /tmp/optio-npm-fixes --ignore-scripts --no-package-lock --no-audit --no-fund undici@6.29.1 ip-address@10.7.5 \
    && rm -rf /usr/local/lib/node_modules/npm/node_modules/undici /usr/local/lib/node_modules/npm/node_modules/ip-address \
    && cp -a /tmp/optio-npm-fixes/node_modules/undici /tmp/optio-npm-fixes/node_modules/ip-address /usr/local/lib/node_modules/npm/node_modules/ \
    && rm -rf /tmp/optio-npm-fixes /root/.npm

# Non-root user (UID 1001 to match k8s securityContext)
RUN groupadd -g 1001 agent \
    && useradd -m -s /bin/bash -u 1001 -g 1001 agent

# ---- Agent layers on the selected toolchain ----
FROM ${AGENT_TOOLCHAIN_IMAGE:-agent-toolchain}
USER root

# Workspace + Optio scripts
RUN mkdir -p /workspace /opt/optio
COPY scripts/repo-init.sh /opt/optio/repo-init.sh
RUN chmod +x /opt/optio/repo-init.sh

# MCP bridge (built in the `bridge` stage above); world-readable for the agent user
COPY --from=bridge --chmod=0755 /app/packages/mcp-bridge/dist/mcp-bridge.js /opt/optio/mcp-bridge.js
COPY --from=bridge --chmod=0755 /app/packages/mcp-bridge/dist/controller-mcp.js /opt/optio/controller-mcp.js

# Optio credential helpers for dynamic token refresh (GitHub + GitLab)
COPY scripts/optio-git-credential /usr/local/bin/optio-git-credential
COPY scripts/optio-gh-wrapper /usr/local/bin/optio-gh-wrapper
COPY scripts/optio-glab-wrapper /usr/local/bin/optio-glab-wrapper
RUN chmod +x /usr/local/bin/optio-git-credential /usr/local/bin/optio-gh-wrapper /usr/local/bin/optio-glab-wrapper

RUN chown -R agent:agent /workspace

USER agent
WORKDIR /workspace

ENTRYPOINT ["/opt/optio/repo-init.sh"]
