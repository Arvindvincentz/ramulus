# syntax=docker/dockerfile:1.7
# Multi-stage self-hosted Ramulus Relay + Zero-Install Mobile Web/H5 shell.
# Build from the repository root:
#   docker build -f apps/relay/Dockerfile -t ramulus-relay .

FROM node:24-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.28.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json turbo.json ./
COPY packages ./packages
COPY apps/relay ./apps/relay
COPY apps/web ./apps/web

RUN pnpm install --frozen-lockfile --filter @ramulus/relay... --filter @ramulus/web...
RUN pnpm --filter @ramulus/web build

FROM node:24-alpine AS runtime
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.28.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/core ./packages/core
COPY packages/relay-transport ./packages/relay-transport
COPY apps/relay ./apps/relay
COPY --from=builder /app/apps/web/dist ./apps/web/dist

RUN pnpm install --frozen-lockfile --prod --filter @ramulus/relay... && chown -R node:node /app

USER node

ENV NODE_ENV=production \
    RAMULUS_RELAY_HOST=0.0.0.0 \
    RAMULUS_RELAY_PORT=4318 \
    RAMULUS_RELAY_WEB_DIST=/app/apps/web/dist

EXPOSE 4318

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4318/healthz | grep -q ok || exit 1

CMD ["node", "apps/relay/src/main.ts"]
