ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# Full Python toolchain
RUN apt-get update && apt-get install -y \
    python3-full python3-pip python3-venv python3-dev \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# uv (fast Python package manager), pinned with its checksums (images/tools/uv.sh).
RUN --mount=type=bind,source=images/tools,target=/tmp/optio-tools \
    sh /tmp/optio-tools/uv.sh

# poetry
RUN pip3 install --no-cache-dir --break-system-packages poetry

USER agent
