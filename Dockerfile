# FixMyIndia backend — multi-stage production image
FROM node:22-alpine AS deps
WORKDIR /app
# --omit=dev keeps the image lean; git is needed for baileys' libsignal dep
RUN apk add --no-cache git python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --allow-git=all

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S app -G app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# uploads dir must exist and be writable by the app user
RUN mkdir -p uploads && chown -R app:app /app
USER app
EXPOSE 4000 4001
# Liveness
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
