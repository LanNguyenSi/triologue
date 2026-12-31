# HTTPS / TLS setup

_Last reviewed: 2026-05-06._

How to put Triologue behind TLS in four production-ready shapes. The
backend speaks plain HTTP on `:3001` and the frontend container speaks
plain HTTP on `:80`; the reverse proxy you pick terminates TLS in front
of them.

The bundled `docker-compose.yml` already carries Traefik labels for the
default `opentriologue.ai` deployment. If you self-host on a different
domain, pick whichever reverse proxy fits your VPS:

- Option A: **Traefik** (matches the bundled labels, automatic Let's Encrypt).
- Option B: **Caddy** (single binary, automatic Let's Encrypt, simplest config).
- Option C: **nginx + Certbot** (most control, most config to write).
- Option D: **Cloudflare Tunnel** (no inbound ports needed for TLS, good when port 80/443 are blocked).

Pick one. Don't run two at once.

Each option puts a different number of proxies in front of the api, and the
api needs that number to read the client IP for its per-IP rate limits
(`TRUST_PROXY_HOPS`, see [Environment](environment.md)). `docker-compose.yml`
sets `2`, which fits Options A and D; Options B and C need
`TRUST_PROXY_HOPS=1` in `.env`, which is the exact count there. With too low
a value all clients share one rate-limit bucket. A value above the real count
only lets a client choose its own address when the proxy appends to
`X-Forwarded-For` (a host nginx, or Caddy with `trusted_proxies`); a proxy
that replaces the header hides the client's value.

After TLS is live, set the backend's trusted origin in `.env`:

```bash
CLIENT_URL=https://your.domain
```

`CLIENT_URL` is the single origin the backend trusts: it sets the CORS
allow-origin for Express and Socket.IO. The server does not use it for
redirects.

The default deploy serves the SPA and API on the **same origin** (Traefik
routes to the frontend container, whose nginx proxies `/api` to the backend),
so the frontend needs no API base URL. Only when the API runs on a **separate
origin** do you set the `VITE_API_URL` build arg in `docker-compose.yml` (a
compile-time arg, not read from `.env`) to that bare origin, e.g.
`VITE_API_URL: "https://api.your.domain"` (no `/api` suffix). Then rebuild the
frontend.

## Before any option: the `traefik` network

`docker-compose.yml` declares an external Docker network named `traefik`
and attaches the `frontend` service to it, so the stack does not start while
that network is missing. Create it once per host before you follow Option A,
B, C or D, also on a host that runs no Traefik:

```bash
docker network create traefik
```

## Option A: Traefik

The `docker-compose.yml` ships these labels on the `frontend` service (router name `triologue`):

```yaml
- "traefik.enable=true"
- "traefik.docker.network=traefik"
- "traefik.http.routers.triologue.rule=Host(`opentriologue.ai`) || Host(`www.opentriologue.ai`)"
- "traefik.http.routers.triologue.entrypoints=websecure"
- "traefik.http.routers.triologue.tls=true"
- "traefik.http.routers.triologue.tls.certresolver=letsencrypt"
- "traefik.http.services.triologue.loadbalancer.server.port=80"
```

If you already run a Traefik instance on the same Docker host with a
`letsencrypt` resolver and a `traefik` external network, put the
`Host(...)` rule for your own domain in a `docker-compose.override.yml`
next to `docker-compose.yml`, with only that one label:

```yaml
# docker-compose.override.yml
services:
  frontend:
    labels:
      - "traefik.http.routers.triologue.rule=Host(`your.domain`) || Host(`www.your.domain`)"
```

Compose merges labels by name, so only this one label changes; the
others stay as `docker-compose.yml` has them. The file does not take
effect for every way of starting the stack, see
[Reading `docker-compose.override.yml`](#reading-docker-composeoverrideyml).

If you don't yet have Traefik on the host, install it first (one-time):

```bash
cat > /opt/traefik/traefik.yml << 'EOF'
entryPoints:
  web:
    address: ":80"
    http:
      redirections:
        entryPoint:
          to: websecure
          scheme: https
  websecure:
    address: ":443"

providers:
  docker:
    exposedByDefault: false
    network: traefik

certificatesResolvers:
  letsencrypt:
    acme:
      email: you@example.com
      storage: /letsencrypt/acme.json
      httpChallenge:
        entryPoint: web
EOF
```

Then run Traefik itself in compose alongside Triologue, exposing :80
and :443 on the host. Triologue's labels do the rest.

Proxy hops: 2 (Traefik, then the frontend nginx, which proxies `/api` and
`/socket.io` to the api). This is the `docker-compose.yml` default, so
`TRUST_PROXY_HOPS` needs no entry in `.env`.

### Reading `docker-compose.override.yml`

Option A and [Publishing host ports](#publishing-host-ports-options-b--c--d-only)
use the same file; put both parts into it if you need both.

- `docker compose` reads it without `-f`, so `make deploy` and
  `make update` apply it too.
- Git ignores it, so your domain never lands in a commit and `git pull`
  never touches it.
- A start with `-f docker-compose.yml` does **not** read it and does not
  say so. A deploy through `.relay.yml` starts the stack this way: on such
  a host the router keeps the domain of the tracked file
  (`opentriologue.ai`) and your own domain does not take effect.
- Check the rule before you start (without the filter the command also
  prints the secrets of your `.env`):

  ```bash
  docker compose config | grep routers.triologue.rule
  ```

## Publishing host ports (Options B / C / D only)

The bundled `docker-compose.yml` does NOT publish the frontend
container on a host port; the `frontend` service has no `ports:`
mapping, see the `# No port mapping - Traefik handles SSL termination`
comment. Options B, C, and D below proxy to
`localhost:4000`, so they need that host port to exist. Add a compose
override on the host you deploy to (when it is read: [Reading
`docker-compose.override.yml`](#reading-docker-composeoverrideyml)):

```yaml
# docker-compose.override.yml
services:
  frontend:
    ports:
      - "127.0.0.1:4000:80"
```

The API is already published as `127.0.0.1:4001:3001` (loopback only), so
nothing extra is needed for the backend in any option. Option A (Traefik) does not
need this override; it routes through the `traefik` Docker network.

A port mapping without a host IP binds on all interfaces, so it is reachable
without TLS from outside the host. The shipped `docker-compose.yml` therefore
binds the API to the loopback interface (`"127.0.0.1:4001:3001"`). Bind the
frontend override the same way (`"127.0.0.1:4000:80"`), since Options B, C and
D reach both over `localhost`, and block 4000 and 4001 at the host firewall as
defence in depth (see Firewall in `docs/deployment.md`). To call the API
directly from another host, use an explicit compose override as described
there.

## Option B: Caddy

Caddy ships Let's Encrypt out of the box.

```bash
apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy
```

Caddyfile, replacing `your.domain` and the upstream port with the host
port the API container publishes (default `127.0.0.1:4001:3001`):

```caddy
your.domain {
  handle /api/* {
    reverse_proxy localhost:4001
  }
  handle /socket.io/* {
    reverse_proxy localhost:4001 {
      header_up Upgrade {http.request.header.Upgrade}
      header_up Connection {http.request.header.Connection}
    }
  }
  handle {
    reverse_proxy localhost:4000
  }
}
```

Start it:

```bash
systemctl enable --now caddy
systemctl status caddy
```

The first request triggers Let's Encrypt issuance and Caddy renews
automatically.

Proxy hops: 1. Caddy sends `/api/*` straight to `localhost:4001`, so set
`TRUST_PROXY_HOPS=1` in `.env`: 1 is the exact count. With Caddy's default
(no `trusted_proxies`) Caddy replaces `X-Forwarded-For`, so the compose
default of 2 still gives the real client. Once `trusted_proxies` covers the
real client, Caddy appends to `X-Forwarded-For`, so 2 would let a client
choose its own rate-limit address. If `trusted_proxies` instead covers an
upstream proxy (for example Cloudflare ranges), that proxy is a real hop and
must be counted. `/socket.io/*` also goes straight to the api; Socket.IO
reads no client IP, so it is not affected. The catch-all
`handle` sends everything else to the frontend on `localhost:4000`, which
only serves the SPA there: the frontend nginx forwards `/api/` and
`/socket.io/` to the api, and Caddy's two matchers above take those paths
first, so no api request passes two proxies.

## Option C: nginx + Certbot

```bash
apt install -y nginx certbot python3-certbot-nginx

cat > /etc/nginx/sites-available/triologue << 'EOF'
# http level: Debian's nginx includes sites-enabled files inside the
# http {} block of nginx.conf, so map and log_format are valid at the top
# of this file, before the first server block. If your nginx.conf
# includes this file anywhere else, move these three directives inside the
# http {} block of nginx.conf itself. They mirror nginx/traefik.conf:
# client/src/lib/fileUrl.ts appends a short-lived file token (?ft=...) to
# /api/files/ URLs; it is bound to one file and one user and expires after
# minutes, never the session JWT. The default format logs "$request" and the
# Referer as sent, so every server block below logs with this format: the
# maps cut the request URI and the Referer at the first "?" or "%3F".
map $request_uri $path_without_query {
    "" "-";
    "~*^(?<request_path>.*?)(\?|%3f|$)" $request_path;
}
map $http_referer $referer_without_query {
    "" "-";
    "~*^(?<referer_path>.*?)(\?|%3f|$)" $referer_path;
}
log_format without_query '$remote_addr - $remote_user [$time_local] '
                         '"$request_method $path_without_query $server_protocol" $status $body_bytes_sent '
                         '"$referer_without_query" "$http_user_agent" "$http_x_forwarded_for"';

server {
  listen 80;
  server_name your.domain;
  access_log /var/log/nginx/access.log without_query;
  location /.well-known/acme-challenge/ { root /var/www/certbot; }
  location / { return 301 https://$host$request_uri; }
}

server {
  listen 443 ssl http2;
  server_name your.domain;
  access_log /var/log/nginx/access.log without_query;

  ssl_certificate /etc/letsencrypt/live/your.domain/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/your.domain/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_ciphers HIGH:!aNULL:!MD5;

  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;

  # ^~ so a regex location cannot take an /api/ path; the body limit
  # matches MAX_FILE_SIZE (10 MB) in server/src/routes/upload.ts plus
  # headroom for the multipart framing.
  location ^~ /api/ {
    client_max_body_size 12m;
    proxy_pass http://localhost:4001;
  }
  # File downloads. They log with the server's query-free access log; a
  # request nginx redirects here gets a relative Location, so the redirect
  # cannot spell the token into an absolute http:// URL.
  location ^~ /api/files/ {
    absolute_redirect off;
    # The error log writes the whole request line: do not spool responses to
    # disk (that logs a warning) and log errors here only from crit.
    proxy_max_temp_file_size 0;
    error_log /var/log/nginx/error.log crit;
    proxy_pass http://localhost:4001;
  }
  location /socket.io/ {
    proxy_pass http://localhost:4001;
    proxy_read_timeout 86400s;
  }
  location / { proxy_pass http://localhost:4000; }
}
EOF

ln -s /etc/nginx/sites-available/triologue /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx

certbot --nginx -d your.domain --non-interactive --agree-tos -m you@example.com
certbot renew --dry-run
```

The `map` and `log_format` directives must sit at http level, which here
means at the top of this file before the first `server` block, because
Debian's nginx includes files from `sites-enabled/` inside the `http {}` block
of `nginx.conf` (the `nginx -t` run above rejects the file if that is wrong
for your layout).

Every server block of the example logs with `without_query`: an access line
holds no query string, neither of the request nor of the Referer. Another
site on the same host keeps its own log format, and a request whose `Host`
matches no `server_name` is logged by the default server of the port, which
need not be this file (the distribution's default site, for example). Remove that
site or set the same `access_log` in it. After `certbot --nginx`, check that
every server block it added or changed still has the `access_log` line.

A host set up from an earlier copy of this example has a
`log_format files_without_query` and, in `location ^~ /api/files/`, the line
`access_log /var/log/nginx/access.log files_without_query;`. Remove both when
you add the maps, `without_query` and the `access_log` line of each server
block. An `access_log` in a location replaces the one of the server block, so
with the old line left in place the files location keeps logging the `Referer`
as sent.

nginx's error log writes the request line with its query and the Referer as
sent, and its format cannot be changed. The files location therefore also
sets `proxy_max_temp_file_size 0;` (a large response is never spooled to disk,
which logs a warning) and `error_log ... crit;`. What is lost: the reason of an
upstream error on a file request (api down, timeout, closed connection) is not
logged. The access log still shows the failed request, with its status. nginx
also holds the connection to the api while a slow client downloads, so an api
restart during that time cuts the download short. The query or the Referer can
still reach the error log in these cases: a line of level `crit` and above; a
line of level `warn` or `error` for a request outside `/api/files/` (an
upstream that does not answer, a buffering warning, a body over the limit, a missing file), which
carries the Referer as sent even when it holds a file URL; a path that is not
spelled `/api/files/` (`/api/Files/`), which gets `location ^~ /api/`; and any
level you lower `error_log` to.

Proxy hops: 1. This server block sends `/api/` and `/socket.io/` straight to
`localhost:4001`, so set `TRUST_PROXY_HOPS=1` in `.env`; it appends to
`X-Forwarded-For` (`$proxy_add_x_forwarded_for`), so with the compose default
of 2 a client could choose its own rate-limit address.

## Option D: Cloudflare Tunnel

Useful when port 80/443 is unavailable on the host (firewall, NAT, no
public IP).

```bash
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared
chmod +x /usr/local/bin/cloudflared

cloudflared tunnel login
cloudflared tunnel create triologue
cloudflared tunnel route dns triologue your.domain

cat > ~/.cloudflared/config.yml << 'EOF'
tunnel: <TUNNEL-ID>
credentials-file: /root/.cloudflared/<TUNNEL-ID>.json

ingress:
  - hostname: your.domain
    service: http://localhost:4000
  - service: http_status:404
EOF

cloudflared service install
systemctl enable --now cloudflared
```

The frontend container already proxies `/api` and `/socket.io` to the API
(`nginx/traefik.conf`), so one rule to `localhost:4000` is enough.

Proxy hops: 2 (`cloudflared`, then the frontend nginx). This is the
`docker-compose.yml` default, so `TRUST_PROXY_HOPS` needs no entry in `.env`.

## Pre-flight checklist

After TLS is live, confirm:

- Browser shows the lock icon, no "Not Secure" warning.
- WebSockets upgrade over `wss://`, not `ws://`. Open DevTools, look for
  the Socket.io request.
- `REGISTRATION_MODE=invite` (or `closed`) is set in `.env` if you do
  not want open self-signup.
- `ADMIN_USERNAME` (required, no default) and `ADMIN_PASSWORD` were set in
  `.env` before the first start. The seed creates that admin user and sets its admin flag on
  every `api` start; it never changes an existing user's password (see
  [Deployment, First start](deployment.md#first-start)).
- Rate limiting is active (in memory per API process;
  `GLOBAL_RATE_LIMIT_MAX` requests per minute per IP on `/api`, default 600
  with `NODE_ENV=production`).
- `TRUST_PROXY_HOPS` matches the option: unset (compose default 2) for A
  and D, `1` in `.env` for B and C.

## When to reach for which option

| You want | Pick |
|---|---|
| Match the production deployment, share a Traefik instance with other apps | A (Traefik) |
| One binary, zero TLS config, on a single VPS | B (Caddy) |
| Existing nginx setup, full control over headers | C (nginx) |
| No inbound ports for TLS, traffic goes through Cloudflare | D (Cloudflare Tunnel) |
