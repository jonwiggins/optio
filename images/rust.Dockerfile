ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# Build tools
RUN apt-get update && apt-get install -y build-essential pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*

USER agent

# Rust via rustup.
# rustup-init pinned with its checksums, then the stable toolchain (images/tools/rustup.sh).
RUN --mount=type=bind,source=images/tools,target=/tmp/optio-tools \
    sh /tmp/optio-tools/rustup.sh
ENV PATH="/home/agent/.cargo/bin:${PATH}"

# Common tools
RUN cargo install cargo-watch \
    && cargo install cargo-nextest --locked || true
