# syntax=docker/dockerfile:1.7
#
# ASRS production image: the Next.js server, the PostgreSQL worker thread it
# loads at runtime (scripts/postgres-sync-worker.cjs), the Amazon RDS CA
# bundle, and the tools to run database migrations (bash, psql).
#
# Build:  docker build -t asrs-app .      (or: docker compose build)
# Run:    see docker-compose.yml

ARG NODE_VERSION=22

# ---- Dependencies (all of them: the build needs Tailwind/PostCSS) ----------
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# No install scripts are needed to build or run the app (the only native
# module, better-sqlite3, is used by the test suite only).
RUN npm ci --ignore-scripts --no-audit --no-fund

# ---- Build ----------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# `next build` loads the API route modules, which create the database client.
# It needs a connection string to construct but never connects during the
# build, so a placeholder is used here only.
RUN DATABASE_URL=postgres://build:build@127.0.0.1:1/build \
    NODE_OPTIONS=--max-old-space-size=1536 \
    node_modules/.bin/next build --webpack \
 && rm -rf .next/cache \
 && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

# ---- Runtime --------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    DATABASE_SSL_CA=/app/certs/global-bundle.pem

# Amazon RDS certificate authorities, for verified TLS to the database
# (DATABASE_SSL_CA above; psql uses it via PGSSLROOTCERT in docker-compose.yml).
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/certs/global-bundle.pem

COPY --from=build --chown=node:node /app/package.json /app/next.config.mjs ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build --chown=node:node /app/public ./public
# The database worker thread is loaded from ./scripts at runtime; the
# migration scripts and SQL files are used by the migrate/bootstrap services.
COPY --from=build --chown=node:node /app/scripts ./scripts
COPY --from=build --chown=node:node /app/database ./database
# The initiatives route keeps a JSON copy of initiatives under src/data.
RUN mkdir -p /app/src/data && chown node:node /app/src/data

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node_modules/.bin/next", "start"]
