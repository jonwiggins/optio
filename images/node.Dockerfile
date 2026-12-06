ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# bun (pnpm and yarn are already provided by corepack in the base image). Its
# archive needs unzip, which the minimal base image leaves out.
RUN apt-get update && apt-get install -y --no-install-recommends unzip \
    && rm -rf /var/lib/apt/lists/*
# bun: the release archive https://bun.sh/install picks on a host with AVX2,
# checked against the release's SHASUMS256.txt; a new version needs both.
ARG BUN_VERSION=1.4.5
RUN case "$(dpkg --print-architecture)" in \
        amd64) bun_target=x64 bun_sha256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb ;; \
        arm64) bun_target=aarch64 bun_sha256=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84 ;; \
        *) echo "Unsupported bun architecture" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${bun_target}.zip" -o /tmp/bun.zip \
    && echo "$bun_sha256  /tmp/bun.zip" | sha256sum -c - \
    && unzip -q -j /tmp/bun.zip "bun-linux-${bun_target}/bun" -d /usr/local/bin \
    && rm /tmp/bun.zip

# Build tools for native modules
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends build-essential python3-dev \
    && rm -rf /var/lib/apt/lists/*

USER agent
