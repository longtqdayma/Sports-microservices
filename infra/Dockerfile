# syntax=docker/dockerfile:1
# ---- Dockerfile dùng chung cho mọi Node service (multi-stage, non-root) ----
ARG NODE_VERSION=20-alpine

FROM node:${NODE_VERSION} AS deps
ARG SERVICE
WORKDIR /app
COPY package.json ./
COPY packages/common/package.json packages/common/
COPY services/${SERVICE}/package.json services/${SERVICE}/
# Chỉ cài dependency của workspace cần thiết -> image nhỏ, build cache tốt
RUN npm install --omit=dev --no-audit --no-fund

FROM node:${NODE_VERSION} AS runtime
ARG SERVICE
ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=384"
WORKDIR /app
RUN apk add --no-cache curl tini && addgroup -g 10001 app && adduser -u 10001 -G app -s /bin/sh -D app
COPY --from=deps --chown=app:app /app/node_modules ./node_modules
COPY --chown=app:app package.json ./
COPY --chown=app:app packages/common ./packages/common
COPY --chown=app:app services/${SERVICE} ./services/${SERVICE}
ENV SERVICE_DIR=services/${SERVICE}
USER app
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD curl -fsS http://127.0.0.1:${PORT:-3000}/healthz || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["sh", "-c", "node $SERVICE_DIR/src/index.js"]
