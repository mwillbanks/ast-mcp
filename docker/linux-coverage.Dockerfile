# syntax=docker/dockerfile:1
FROM --platform=linux/arm64 oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS base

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
