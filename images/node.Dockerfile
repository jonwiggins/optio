ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# bun (pnpm and yarn are already provided by corepack in the base image). Its
# archive needs unzip, which the minimal base image leaves out.
RUN apt-get update && apt-get install -y --no-install-recommends unzip \
    && rm -rf /var/lib/apt/lists/*
# bun: the latest release, its signed checksums checked (images/tools/bun.sh).
RUN --mount=type=bind,source=images/tools,target=/tmp/optio-tools \
    sh /tmp/optio-tools/bun.sh

# Build tools for native modules
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends build-essential python3-dev \
    && rm -rf /var/lib/apt/lists/*

USER agent
