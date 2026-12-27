# Triologue Frontend Dockerfile
FROM node:24-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8 AS builder

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --no-audit --no-fund

# Copy source code
COPY . .

# Build arguments for environment variables
ARG VITE_API_URL
ARG VITE_SENTRY_DSN

# Build the app
RUN npm run build

# Production stage with nginx
FROM nginx:alpine@sha256:713fc2ebfd92e8217db451477182ee91944b123d2b1ee9fd5a8c6e91ca6c3a11

# Copy nginx configuration. This is the plain-HTTP default (no TLS: the image
# ships no certificates); every deployment that terminates TLS elsewhere or in
# its own way mounts its own config over /etc/nginx/conf.d/default.conf.
COPY nginx.default.conf /etc/nginx/conf.d/default.conf

# Copy built app
COPY --from=builder /app/dist /usr/share/nginx/html

# nginx runs as the image's nginx user (uid 101), master and workers. The base
# nginx.conf names a user and a pid path only root can use, and the cache
# directory (nginx's temp paths) belongs to root. The default config is made
# readable for that user whatever its mode was in the build context. Port 80
# needs no capability: Docker sets net.ipv4.ip_unprivileged_port_start=0 in the
# container. The greps fail the build if the base nginx.conf changed shape so
# that the pid line was not replaced or a user line is left.
RUN sed -i -e '/^user[[:space:]]/d' -e 's|^pid[[:space:]].*|pid /tmp/nginx.pid;|' /etc/nginx/nginx.conf \
  && grep -qx 'pid /tmp/nginx.pid;' /etc/nginx/nginx.conf \
  && ! grep -Eq '^[[:space:]]*user[[:space:]]' /etc/nginx/nginx.conf \
  && chown -R nginx:nginx /var/cache/nginx \
  && chmod 644 /etc/nginx/conf.d/default.conf
USER nginx

# Expose ports: the default config and both compose mounts listen on 80 only,
# TLS is terminated by Traefik (production) or not at all (dev).
EXPOSE 80

# Start nginx
CMD ["nginx", "-g", "daemon off;"]