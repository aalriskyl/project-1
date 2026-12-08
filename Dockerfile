# syntax=docker/dockerfile:1

FROM oven/bun:1.4.5-alpine AS deps
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Standalone migration image: `docker build --target migrate .`
# The runtime image intentionally omits drizzle-kit (a devDependency).
FROM oven/bun:1.4.5-alpine AS migrate
WORKDIR /app
COPY --chown=bun:bun package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY --chown=bun:bun drizzle.config.ts tsconfig.json ./
COPY --chown=bun:bun src/db/schema ./src/db/schema
COPY --chown=bun:bun src/db/migrations ./src/db/migrations
USER bun
CMD ["bun", "run", "db:migrate"]

FROM oven/bun:1.4.5-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun src ./src

USER bun
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD sh -c 'wget -qO- "http://127.0.0.1:${PORT:-3000}/health" > /dev/null || exit 1'

CMD ["sh", "-c", "if [ \"${AUTO_MIGRATE:-false}\" = \"true\" ]; then bun run src/db/migrate.ts; fi && exec bun run src/index.ts"]
