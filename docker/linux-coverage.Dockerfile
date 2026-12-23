# syntax=docker/dockerfile:1
FROM --platform=linux/arm64 oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS base

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git gzip libicu76 tar

FROM base AS qualification
WORKDIR /workspace
COPY . .
RUN --mount=type=cache,target=/workspace/node_modules,sharing=locked \
    --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    --mount=type=cache,target=/root/.cache,sharing=locked \
    bun ci && AST_MCP_QUALIFY_EMBEDDINGS=1 bun run intelligence:qualify

FROM base AS coverage
WORKDIR /workspace
COPY . .
RUN --mount=type=cache,target=/workspace/node_modules,sharing=locked \
    --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    bun ci && bun run test:coverage
