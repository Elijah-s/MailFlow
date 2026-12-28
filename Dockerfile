# ============================================
# Multi-stage Dockerfile for MailFlow v2.0.0
# ============================================

ARG NODE_ALPINE_IMAGE=node:22-alpine3.23

# Stage 1: Build frontend
FROM ${NODE_ALPINE_IMAGE} AS frontend-builder
WORKDIR /app/client

ARG NPM_REGISTRY=https://registry.npmjs.org

COPY client/package*.json ./
RUN npm config set registry "${NPM_REGISTRY}" && \
    npm config set fetch-timeout 600000 && \
    npm config set fetch-retries 5 && \
    npm config set maxsockets 5 && \
    npm ci --prefer-offline --no-audit || npm ci --no-audit

COPY client/ ./
RUN NODE_OPTIONS="--max-old-space-size=2048" npm run build && test -s dist/index.html && test -d dist/assets

# Stage 2: Install backend production dependencies
FROM ${NODE_ALPINE_IMAGE} AS backend-builder
WORKDIR /app/server

ARG NPM_REGISTRY=https://registry.npmjs.org

COPY server/package*.json ./
RUN npm config set registry "${NPM_REGISTRY}" && \
    npm config set fetch-timeout 600000 && \
    npm config set fetch-retries 5 && \
    npm config set maxsockets 5 && \
    npm ci --omit=dev --prefer-offline --no-audit || npm ci --omit=dev --no-audit

# Stage 3: Production runtime
FROM ${NODE_ALPINE_IMAGE} AS runtime

RUN apk add --no-cache nginx su-exec

WORKDIR /app

COPY --from=backend-builder /app/server/node_modules ./server/node_modules
COPY server/ ./server/
COPY --from=frontend-builder /app/client/dist ./client/dist
COPY nginx.conf /etc/nginx/nginx.conf
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

RUN mkdir -p /app/server/uploads/avatars /app/server/uploads/mail-inline /app/server/runtime-config && \
    chown -R node:node /app/server/uploads /app/server/runtime-config

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=5 \
    CMD if [ "$PROCESS_ROLE" = worker ]; then node /app/server/scripts/check-runtime-health.js; else wget --no-verbose --tries=1 --spider http://127.0.0.1/api/ready || exit 1; fi

CMD ["/docker-entrypoint.sh"]
