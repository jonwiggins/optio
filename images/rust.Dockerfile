ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# Build tools
RUN apt-get update && apt-get install -y build-essential pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*

USER agent

# Rust via rustup.
# rustup-init itself (what https://sh.rustup.rs downloads and runs), checked
# against the .sha256 static.rust-lang.org publishes beside it; a new version
# needs both. It installs the stable toolchain, verified by rustup.
ARG RUSTUP_VERSION=1.29.3
RUN case "$(uname -m)" in \
        x86_64) rustup_target=x86_64-unknown-linux-gnu rustup_sha256=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;; \
        aarch64) rustup_target=aarch64-unknown-linux-gnu rustup_sha256=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282 ;; \
        *) echo "Unsupported rustup architecture" >&2; exit 1 ;; \
    esac \
    && curl --proto '=https' --tlsv1.2 -fsSL "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${rustup_target}/rustup-init" -o /tmp/rustup-init \
    && echo "$rustup_sha256  /tmp/rustup-init" | sha256sum -c - \
    && chmod +x /tmp/rustup-init \
    && /tmp/rustup-init -y \
    && rm /tmp/rustup-init
ENV PATH="/home/agent/.cargo/bin:${PATH}"

# Common tools
RUN cargo install cargo-watch \
    && cargo install cargo-nextest --locked || true
