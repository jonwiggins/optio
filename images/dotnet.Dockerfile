ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# Where the SDKs live; no telemetry and no first-run banner. No first-run
# workload check either: the image installs no workloads, and the 10.0 SDK's
# check prints "An issue was encountered verifying workloads" in every new home.
ENV DOTNET_ROOT="/usr/share/dotnet"
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1
ENV DOTNET_NOLOGO=1
ENV DOTNET_SKIP_WORKLOAD_INTEGRITY_CHECK=1
ENV DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE=1
ENV DOTNET_GENERATE_ASPNET_CERTIFICATE=false
ENV NUGET_XMLDOC_MODE=skip
ENV MSBUILDTERMINALLOGGER=off
ENV DOTNET_INSTALL_DIR="/usr/share/dotnet"

# .NET SDKs: the current LTS (10.0) and STS (11.0) side by side in
# /usr/share/dotnet, from Microsoft's release archives. SHA-512s from each
# channel's https://builds.dotnet.microsoft.com/dotnet/release-metadata/<channel>/releases.json
# (`sdk.files`, linux-x64 and linux-arm64); a new version needs both. 11.0 is
# unpacked last, so the `dotnet` host the archives share is its newer one;
# `|| exit 1` makes a failed download or check inside the loop fail the build.
ARG DOTNET_SDK_10_VERSION=10.0.405
ARG DOTNET_SDK_11_VERSION=11.0.101
ARG DOTNET_INSTALL_COMMIT=ee83f9c42135205be4e0503bd472b6f99c9b7d51
ARG DOTNET_INSTALL_SHA256=082f7685e156738a1b2e2ed8381a621870d4ce8e8c59278034556f05c186eb2e
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        libicu74 libssl3t64 zlib1g libgssapi-krb5-2 tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && dotnet_arch="$(dpkg --print-architecture)" \
    && case "$dotnet_arch" in \
        amd64) dotnet_rid=x64 \
            sdk10_sha512=04194d97c08e371b9a91fa0617ad23dc6b228d3f7c776201c01af1433d569f95f3f30c88c6617c3bbc70f54eb8b4c4333a8b02bdb3ec80fb684dce54e2a37da5 \
            sdk11_sha512=295c0ef8402bc44557afca3ec502aae5cff0fd3b0311e3aa617b15b04d5346bec039012c109fc27f116ab4db2b96f3af0846d72b38dfc5fd7d1aa2c0fc2d6c06 ;; \
        arm64) dotnet_rid=arm64 \
            sdk10_sha512=edd11c67120c01ca567547f5eaf018fbff6dad7f3bf09b2528b81f4e52c99aec931be3a486552578b988937ef3fabf7a097e9d9fdc91473c79503ae3cee8d7bb \
            sdk11_sha512=cb8d2352cd729ecfdbf77df0f4fcd35304913bf4a6ad446c07a83b88190a51ec95a643372deca51e5d5ae24a7e539f347daefb7f8b3a20daf7c84d7d6847de7e ;; \
        *) echo "Unsupported .NET architecture: $dotnet_arch" >&2; exit 1 ;; \
    esac \
    && mkdir -p /usr/share/dotnet \
    && for sdk in "${DOTNET_SDK_10_VERSION} ${sdk10_sha512}" "${DOTNET_SDK_11_VERSION} ${sdk11_sha512}"; do \
        sdk_version="${sdk% *}" sdk_sha512="${sdk#* }" \
        && curl -fsSL "https://builds.dotnet.microsoft.com/dotnet/Sdk/${sdk_version}/dotnet-sdk-${sdk_version}-linux-${dotnet_rid}.tar.gz" -o /tmp/optio-dotnet.tar.gz \
        && echo "$sdk_sha512  /tmp/optio-dotnet.tar.gz" | sha512sum -c - \
        && tar -C /usr/share/dotnet -xzf /tmp/optio-dotnet.tar.gz \
        && rm /tmp/optio-dotnet.tar.gz \
        || exit 1; \
    done \
    && ln -s /usr/share/dotnet/dotnet /usr/bin/dotnet \
    && curl -fsSL "https://raw.githubusercontent.com/dotnet/install-scripts/${DOTNET_INSTALL_COMMIT}/src/dotnet-install.sh" -o /tmp/dotnet-install.sh \
    && echo "$DOTNET_INSTALL_SHA256  /tmp/dotnet-install.sh" | sha256sum -c - \
    && install -m 0755 /tmp/dotnet-install.sh /usr/local/bin/dotnet-install \
    && rm /tmp/dotnet-install.sh \
    && chown -R agent:agent /usr/share/dotnet \
    && dotnet --list-sdks

USER agent

# .NET global tools (`dotnet tool install -g`) in user home
ENV PATH="/home/agent/.dotnet/tools:${PATH}"
