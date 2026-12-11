# Triologue Backend Dockerfile
FROM node:22-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

WORKDIR /app

# Install system dependencies (+ extraction tooling for attachments)
RUN apt-get update && apt-get install -y \
  curl \
  openssl \
  poppler-utils \
  tesseract-ocr \
  tesseract-ocr-eng \
  tesseract-ocr-deu \
  && rm -rf /var/lib/apt/lists/*

# Copy package files first (for layer caching)
COPY package*.json ./

# Install dependencies
RUN npm ci --no-audit --no-fund

# Copy Prisma schema
COPY prisma ./prisma/

# Generate Prisma client at build time
RUN npx prisma generate

# Copy source code
COPY src ./src/
COPY tsconfig.json ./
COPY openapi.yaml ./openapi.yaml

# Build TypeScript
RUN npm run build

# Copy entrypoint script
COPY entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# Everything the process writes at runtime, and nothing else, belongs to node:
#   /app/uploads, /app/data   attachments and mention limits (bind mount and volume)
#   /app/logs                 winston log files (relative to the working directory)
#   /app/node_modules/.prisma `prisma generate` in entrypoint.sh rewrites the client
# /home/node (npm and prisma caches) is node-owned in the base image, /tmp is
# world-writable; the rest of /app stays root-owned and read-only to the process.
RUN mkdir -p /app/uploads /app/data /app/logs \
  && chown -R node:node /app/uploads /app/data /app/logs /app/node_modules/.prisma

# Run unprivileged: the process parses uploaded files with poppler and tesseract
USER node

# Expose port
EXPOSE 3001

# Health check. The 300s start period covers the prisma generate, migrate
# deploy and seed that entrypoint.sh runs before /api/health answers; a longer
# migration needs this value and the HEALTH_TIMEOUT default of
# scripts/wait-healthy.sh (360) raised together. A healthy start is not
# slower: a passing check marks the container healthy right away.
HEALTHCHECK --interval=30s --timeout=10s --start-period=300s --retries=3 \
  CMD curl -f http://localhost:3001/api/health || exit 1

# Start server with migrations
ENTRYPOINT ["/app/entrypoint.sh"]
