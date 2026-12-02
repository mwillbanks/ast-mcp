# syntax=docker/dockerfile:1
FROM --platform=linux/amd64 debian:13-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

ARG BUN_VERSION=1.4.5
ARG BUN_SHA256=815ab45ec7f549abf87e6869584b506eab088e24225683957b7e150b47d6de30

ENV DEBIAN_FRONTEND=noninteractive

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip wine wine64

RUN mkdir -p /opt/bun \
    && curl --fail --location --silent --show-error \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-windows-x64.zip" \
      --output /tmp/bun-windows-x64.zip \
    && echo "${BUN_SHA256}  /tmp/bun-windows-x64.zip" | sha256sum --check \
    && unzip -j /tmp/bun-windows-x64.zip bun-windows-x64/bun.exe -d /opt/bun \
    && rm -f /tmp/bun-windows-x64.zip

ENV WINEPREFIX=/wineprefix \
    WINEDEBUG=-all \
    BUN_INSTALL_CACHE_DIR=/bun-cache \
    CI=1

WORKDIR /workspace
