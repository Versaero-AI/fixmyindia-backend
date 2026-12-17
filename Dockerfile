# FixMyIndia backend — multi-stage production image
#
#   docker build -t fixmyindia-backend .
#
#   deps   — reproducible install of PRODUCTION dependencies from the lockfile
#   prisma — `npx prisma generate` (schema only; NO database connection needed)
#   runner — app source + generated client, non-root user
#
# .dockerignore keeps .env, uploads/, wa-auth/, git metadata, tests and docs
# out of the build context so they can never end up in the image.

FROM node:22-alpine AS deps
WORKDIR /app
# git/python3/make/g++ are needed to build baileys' libsignal native dep.
RUN apk add --no-cache git python3 make g++
COPY package.json package-lock.json ./
# Reproducible install straight from package-lock.json; dev deps (nodemon)
# are not installed.
RUN npm ci --omit=dev --allow-git=all

FROM node:22-alpine AS prisma
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
# `prisma generate` only reads the schema — it never connects to a database.
# DATABASE_URL below exists solely to satisfy prisma.config.ts during the
# build; it is an inline build-time value in THIS stage and is never persisted
# into the runtime image (the runner stage defines no DATABASE_URL — the real
# value is injected by compose/env at startup).
ENV DATABASE_URL="postgresql://user:pass@127.0.0.1:5432/build_only"
RUN npx prisma generate

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S app -G app

# Production node_modules including the Prisma Client generated above.
COPY --from=prisma /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
COPY src ./src
COPY ws-server.js ecosystem.config.cjs ./

# Runtime directories: uploads (named volume in compose — survives container
# replacement) and wa-auth (WhatsApp session state). Owned by the non-root
# app user so it can write them.
RUN mkdir -p uploads wa-auth && chown -R app:app /app
USER app

EXPOSE 4000 4001

# Liveness probe (image default).
#
# The image's default CMD is the API, whose liveness endpoint is
# `GET /healthz` on $PORT (default 4000) — that is what this probe targets out
# of the box. It never touches a dependency, so a database or Redis outage
# does not make the process look dead; readiness is `GET /readyz`.
#
# The ws-server entrypoint exposes NO /healthz — it answers 404 there, so this
# default probe would (correctly) report that container unhealthy. Containers
# running ws-server therefore select their own probe with HEALTHCHECK_PATH /
# HEALTHCHECK_PORT; docker-compose.yml goes further and declares an explicit,
# service-specific `healthcheck:` block for BOTH services, which overrides
# this default entirely.
#
# Only a 2xx answer passes: 404/500 and "connection refused" all fail.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.HEALTHCHECK_PATH||'/healthz';const t=process.env.HEALTHCHECK_PORT||process.env.PORT||4000;fetch('http://127.0.0.1:'+t+p).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
