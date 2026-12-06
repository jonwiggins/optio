ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# Full Python toolchain
RUN apt-get update && apt-get install -y \
    python3-full python3-pip python3-venv python3-dev \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# uv (fast Python package manager): the release archive
# https://astral.sh/uv/install.sh picks on glibc, checked against the
# release's .sha256 file; a new version needs both.
ARG UV_VERSION=0.13.13
RUN case "$(dpkg --print-architecture)" in \
        amd64) uv_target=x86_64-unknown-linux-gnu uv_sha256=f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9 ;; \
        arm64) uv_target=aarch64-unknown-linux-gnu uv_sha256=0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e ;; \
        *) echo "Unsupported uv architecture" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_target}.tar.gz" -o /tmp/uv.tar.gz \
    && echo "$uv_sha256  /tmp/uv.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --strip-components=1 "uv-${uv_target}/uv" "uv-${uv_target}/uvx" \
    && rm /tmp/uv.tar.gz

# poetry
RUN pip3 install --no-cache-dir --break-system-packages poetry

USER agent
