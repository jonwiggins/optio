ARG BASE_IMAGE=optio-base:latest
FROM ${BASE_IMAGE}

USER root

# Dart SDK. The key must be Google's Linux package signing key, whose
# fingerprint https://www.google.com/linuxrepositories/ lists (apt then checks
# every package against it).
RUN apt-get update && apt-get install -y apt-transport-https \
    && curl -fsSL https://dl-ssl.google.com/linux/linux_signing_key.pub -o /tmp/google.pub \
    && gpg_home="$(mktemp -d)" \
    && GNUPGHOME="$gpg_home" gpg --show-keys --with-colons /tmp/google.pub \
       | awk -F: '$1 == "pub" { p = 1; next } p && $1 == "fpr" { print $10; p = 0 }' > /tmp/google.fpr \
    && printf '%s\n' EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796 | diff - /tmp/google.fpr \
    && gpg --dearmor -o /usr/share/keyrings/dart.gpg < /tmp/google.pub \
    && rm -rf "$gpg_home" /tmp/google.pub /tmp/google.fpr \
    && echo "deb [signed-by=/usr/share/keyrings/dart.gpg] https://storage.googleapis.com/download.dartlang.org/linux/debian stable main" \
    > /etc/apt/sources.list.d/dart_stable.list \
    && apt-get update && apt-get install -y dart \
    && rm -rf /var/lib/apt/lists/*

ENV PATH="/usr/lib/dart/bin:${PATH}"

USER agent

# Dart pub cache in user home
ENV PUB_CACHE="/home/agent/.pub-cache"
ENV PATH="${PUB_CACHE}/bin:${PATH}"

# Common tools
RUN dart pub global activate dart_style
