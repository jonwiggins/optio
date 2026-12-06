ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# Build essentials
RUN apt-get update && apt-get install -y \
    build-essential pkg-config libssl-dev unzip \
    python3-full python3-pip python3-venv python3-dev \
    protobuf-compiler \
    postgresql-client redis-tools \
    docker.io \
    && rm -rf /var/lib/apt/lists/*

# Node.js package managers (pnpm and yarn are provided by Corepack in the base image).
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

# Python tools, as in images/python.Dockerfile.
# uv: the release archive https://astral.sh/uv/install.sh picks on glibc,
# checked against the release's .sha256 file; a new version needs both.
ARG UV_VERSION=0.13.13
RUN case "$(dpkg --print-architecture)" in \
        amd64) uv_target=x86_64-unknown-linux-gnu uv_sha256=f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9 ;; \
        arm64) uv_target=aarch64-unknown-linux-gnu uv_sha256=0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e ;; \
        *) echo "Unsupported uv architecture" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_target}.tar.gz" -o /tmp/uv.tar.gz \
    && echo "$uv_sha256  /tmp/uv.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --strip-components=1 "uv-${uv_target}/uv" "uv-${uv_target}/uvx" \
    && rm /tmp/uv.tar.gz \
    && pip3 install --no-cache-dir --break-system-packages poetry

# Go
ENV GOVERSION=1.27.3
# Release archives and checksums: https://go.dev/dl/
RUN go_arch="$(dpkg --print-architecture)" \
    && case "$go_arch" in \
        amd64) go_sha256=65efbc80fdc1fa2cd2631cad5b481777a68e8725f34e89f50fc6ac714e379b40 ;; \
        arm64) go_sha256=a06e99309dbcbdca1a8ccd2282c3ee146e55930886e26b4f1193269587165f49 ;; \
        *) echo "Unsupported Go architecture: $go_arch" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://go.dev/dl/go${GOVERSION}.linux-${go_arch}.tar.gz" -o /tmp/optio-go.tar.gz \
    && echo "$go_sha256  /tmp/optio-go.tar.gz" | sha256sum -c - \
    && tar -C /usr/local -xzf /tmp/optio-go.tar.gz \
    && rm /tmp/optio-go.tar.gz
ENV PATH="/usr/local/go/bin:/home/agent/go/bin:${PATH}"
ENV GOPATH="/home/agent/go"

USER agent

# Rust, as in images/rust.Dockerfile.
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
