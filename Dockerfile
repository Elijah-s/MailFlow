# ============================================
# Multi-stage Dockerfile for MailFlow
# ============================================

# Stage 1: Build frontend
FROM node:20-alpine AS frontend-builder
WORKDIR /app/client

# Copy package files first for better layer caching
COPY client/package*.json ./
RUN npm install --prefer-offline --no-audit || npm install --prefer-offline --no-audit || npm install

# Copy source and build
COPY client/ ./
RUN NODE_OPTIONS="--max-old-space-size=2048" npm run build

# Stage 2: Install backend production dependencies
FROM node:20-alpine AS backend-builder
WORKDIR /app/server

# Copy package files first for better layer caching
COPY server/package*.json ./
RUN npm install --omit=dev --prefer-offline --no-audit || npm install --omit=dev --prefer-offline --no-audit || npm install --omit=dev

# Stage 3: Production runtime
FROM node:20-alpine AS runtime

# Install nginx for serving frontend static files
RUN apk add --no-cache nginx

# Create app directory
WORKDIR /app

# Copy backend dependencies and source
COPY --from=backend-builder /app/server/node_modules ./server/node_modules
COPY server/ ./server/

# Copy frontend build output
COPY --from=frontend-builder /app/client/dist ./client/dist

# Copy nginx configuration
COPY nginx.conf /etc/nginx/nginx.conf

# Copy startup script
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# Create uploads directory with proper permissions
RUN mkdir -p /app/server/uploads && chown -R node:node /app/server/uploads

# Expose port 80 for nginx
EXPOSE 80

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://127.0.0.1/api/health || exit 1

# Start nginx and node
CMD ["/docker-entrypoint.sh"]
