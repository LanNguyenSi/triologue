# Environment variables

There are two `.env.example` files, one per surface:

- `server/.env.example`, picked up by the manual `cd server && npm run dev` flow.
- `.env.example` at the repo root, picked up by docker-compose and the `make` targets. `make local-env` copies it (or `.env.local`, if present) to `.env` if `.env` does not exist yet, then generates a fresh random `JWT_SECRET` and `ENCRYPTION_KEY` whenever the variable is missing, empty or whitespace-only, or still equal to the placeholder from `.env.example`. `.env` is read with the same parser as the server (dotenv), so `VAR=value` lines (also indented or with `export`), `VAR = value`, `VAR: value`, quoted values and a trailing `# comment` are all understood, and the last assignment of a variable wins. `make local-env` needs node and the server dependencies installed (`npm --prefix server ci`).

The variables operators actually need to set:

| Variable | Required | Default | Purpose |
|----------|----------|---------|---------|
| `DATABASE_URL` | yes | (placeholder) | Postgres connection string |
| `JWT_SECRET` | yes | (placeholder); `make local-env` generates a real value when it is missing, empty, whitespace-only or the placeholder | JWT signing key. At least 32 characters (HS256 wants a 256-bit key). Startup exits when it is empty, whitespace-only, shorter or equal to a placeholder from either `.env.example`; the error names the variable and never prints the value. Generate one with `openssl rand -hex 32`. Replaceable: a new value only signs everybody out (people sign in again), so it needs no copy for a restore, unlike `ENCRYPTION_KEY` and `INTEGRATION_ENCRYPTION_KEY` |
| `FILE_TOKEN_TTL_SECONDS` | no | `300` | Lifetime in seconds of the file-scoped token that `<img src>` and download URLs for `/api/files/` carry in `?ft=` (integer from 5 to 3600; any other value falls back to 300). The token is bound to one file and one user and signed with a key derived from `JWT_SECRET`, so no extra secret is needed. Access is re-checked on every request |
| `POSTGRES_PASSWORD` | yes (compose) | `triologue_secure_password_change_me` in `.env.example` | Postgres password used by the `postgres` service and by `DATABASE_URL` in `docker-compose*.yml`. While it is unset or empty, every compose command (also `down` and `ps`) stops with an error that names it and `.env`. The server logs one startup warning, without the value, when the password in `DATABASE_URL` or this variable is still an example value (the one in `.env.example`, or `password` from `server/.env.example`); it does not refuse to start, because an existing Postgres volume keeps the password it was first created with. To change it, run `ALTER USER` in Postgres and update `.env` together |
| `REDIS_URL` | no | `redis://localhost:6379` | Redis connection for online presence (the `online_users` set and the per-agent `agent_presence:<id>` keys). There is no message cache: a chat message is never written to Redis. The variable has a default, but the API does not start listening until it has connected to Redis. The per-user daily mention counter is also kept in Redis; when Redis is unreachable the mention budget fails open. Redis itself runs bounded to 256 MB with the `noeviction` policy (set in the compose files, not an env var), so it never evicts a live counter or presence entry; see [deployment](deployment.md) "Redis keys and the memory bound". Other rate limits are kept in each API process's memory, not in Redis |
| `MENTION_UNLIMITED_USER_IDS` | no | (empty) | Comma-separated user ids that have no daily mention limit; everyone else may mention agents 15 times per UTC day. The gateway's system account (`gateway-system`) is always unlimited. A changed value reaches the api through its process environment, so recreate the api container after editing it. Set it in `.env`; `docker-compose.yml` and `docker-compose.dev.yml` pass it through |
| `PORT` | no | `3001` | Server port |
| `NODE_ENV` | no | (unset in code; `development` in `server/.env.example`, `production` in the root `.env.example` and the compose files) | `development`, `production`, `test`. When unset, Sentry follows `SENTRY_DSN` alone and the global rate limit is 2000 |
| `API_DOCS_ENABLED` | no | (unset: on, except with `NODE_ENV=production`); `docker-compose.dev.yml` sets `true` | Serves the OpenAPI description (`/api/openapi.yaml`) and Swagger UI (`/api/docs`). `true` turns both on, any other value turns them off and they answer 404; an empty value counts as unset. Set it in `.env` and recreate the api container |
| `CLIENT_URL` | no | `http://localhost:4000` | CORS allow-origin for Express and Socket.IO. Set it to the public origin in production; the root `.env.example` leaves it commented out, and the api logs one startup warning while `NODE_ENV=production` and it is unset. Not used for redirects |
| `APP_URL` | when a connector is used | `http://localhost:3000` | Public base URL. The OAuth callback is `${APP_URL}/api/admin/integrations/oauth/callback` unless the provider's `_REDIRECT_URI` is set |
| `REGISTRATION_MODE` | no | `invite` | `open`, `invite`, or `closed` (see [Vision](VISION.md)) |
| `SENTRY_DSN` | no | (unset) | Enables Sentry when set AND `NODE_ENV != "development"` |
| `ENCRYPTION_KEY` | yes | placeholder in `.env.example`; `make local-env` generates a real value when it is missing, empty, whitespace-only or the placeholder | Encrypts user and project secrets (the Secrets pages and the project Secrets panel) at rest with AES-256-GCM; values stored before that change are AES-256-CBC and stay readable until the secret is saved again. The keys are derived from this value plus the owner or project id. Not used for OAuth tokens. At least 32 characters. Startup exits if unset, empty or whitespace-only, shorter, or equal to a placeholder from either `.env.example`. Values stored under an earlier key cannot be decrypted with a new one. **Not in the backup:** a database dump does not hold this key, so a restore needs a copy of it kept outside this host and apart from the backup sets (a copy next to the checkout on the same disk does not count); without it the restored secrets cannot be read. Every dump ends with a salted fingerprint of the key (never the key), and `make restore` compares it with the running installation, see [Key check at restore](deployment.md#key-check-at-restore). On a new host put the old key into `.env` before the first start, because `make local-env` generates a new one |
| `INTEGRATION_ENCRYPTION_KEY` | when a connector is used | (unset, set manually) | Encrypts the stored OAuth tokens of the SharePoint and Jira connectors with AES-256-GCM, one key for all providers. Connecting a connector fails while it is unset. Keep it stable: changing it makes stored tokens undecryptable, and every connector must be re-authorized. **Not in the backup:** a database dump does not hold this key (only a salted fingerprint of it, which `make restore` compares with the running installation, see [Key check at restore](deployment.md#key-check-at-restore)), so keep a copy outside this host and apart from the backup sets; without it the restored connector tokens cannot be read. On a new host put the old key into `.env` before the first start (`make local-env` does not generate this one) |
| `MICROSOFT_CLIENT_ID` / `_SECRET` / `_REDIRECT_URI` / `_TENANT_ID` | optional | (unset; `_TENANT_ID` defaults to `common`) | Required only if you enable the SharePoint connector, see [Azure app registration](AZURE_APP_REGISTRATION.md), which also notes the Teams status |
| `AGENT_TOKEN_ROTATE_GRACE_SECONDS` | no | `300` | Grace window, in seconds, during which a rotated agent token keeps working as a bearer after `POST /api/agents/:id/token/rotate`. A positive integer, clamped to 30..3600; anything else (empty, non-numeric, zero, negative, decimal) falls back to `300`. See [BYOA architecture](BYOA_SSE_ARCHITECTURE.md#token-rotation-triologue-side) |
| `ATLASSIAN_CLIENT_ID` / `_SECRET` / `_REDIRECT_URI` | optional | (unset) | Required only if you enable the Jira connector, see [Atlassian app registration](ATLASSIAN_APP_REGISTRATION.md) |
| `TEAMS_BOT_SECRET` | to enable the Teams webhook | (unset) | Bearer secret for `POST /api/teams/webhook`, which answers 503 while it is unset |
| `GITHUB_WEBHOOK_SECRET` | to enable the GitHub webhook | (unset) | Signature secret for `POST /api/rooms/webhooks/github`, which answers 503 while it is unset |
| `GLOBAL_RATE_LIMIT_MAX` | no | 600 with `NODE_ENV=production`, else 2000 | Requests per minute per IP on `/api` |
| `TRUST_PROXY_HOPS` | no | `1` in code; `docker-compose.yml` sets `2` | Number of reverse proxies in front of the api. Express reads the client IP (`req.ip`, the key of every per-IP rate limit and the IP in error logs) from `X-Forwarded-For` by skipping this many proxies from the right; entries further left are written by the client and ignored. Use `2` for the bundled Traefik path (Traefik, then the frontend nginx) and for a Cloudflare Tunnel to `localhost:4000`, `1` when Caddy or a host nginx sends `/api` straight to `localhost:4001`, `0` when nothing proxies. Too low puts all clients in one bucket; too high lets a client choose its own IP. A whole number from 0 to 10, surrounding whitespace ignored; an empty value means the code default of 1, but under `docker-compose.yml` an empty or unset value gives 2 (`${TRUST_PROXY_HOPS:-2}`), so set an explicit `1` there for Caddy or a host nginx; any other value (a sign, a decimal, `true`, an address list, more than 10) makes startup exit with an error naming the variable. See [HTTPS setup](HTTPS-SETUP.md) for the value per option |
| `LOG_LEVEL` | no | `info` | Server log level |
| `TRIOLOGUE_ENABLED_CONNECTORS` | no | (unset: all) | Comma-separated connector ids to enable |
| `TRIOLOGUE_ENABLED_PLUGINS` / `TRIOLOGUE_DISABLED_PLUGINS` | no | (unset) | Plugin allow and deny lists, see [Plugin architecture](PLUGIN_ARCHITECTURE.md) |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `ADMIN_USERNAME`: every start; `ADMIN_PASSWORD`: first start | neither has a fallback | Login of the admin user the seed creates, see [Deployment, First start](deployment.md#first-start). An unset, empty or whitespace-only `ADMIN_USERNAME` makes the seed exit with an error before it reads or writes anything, on every start, whether or not an admin exists; `make dev` and `make dev-full` set a missing or blank one to `dev-admin`. When the admin user does not exist yet, the seed exits with an error, before it writes anything, if `ADMIN_PASSWORD` is unset, blank, still the example value from `.env.example` (surrounding whitespace ignored) or shorter than 12 characters. When the admin already exists the start continues: a set but weak value logs one warning, an unset value is silent, and the password is never applied. The admin exists when the user named `ADMIN_USERNAME` exists; if that name is changed or the user is deleted, the next start is the first-start case again, so a strong value has to be set again before either happens. No message contains the value. Read only by the seed, [not passed to the server](#seed-only-variables) |
| `ADMIN_DISPLAY_NAME` | no | the admin's username | Display name of that admin user. A set value is used trimmed; unset, empty or whitespace-only gives the admin's own login name, so there is no built-in display name. Read only by the seed, [not passed to the server](#seed-only-variables) |
| `ICE_WEBHOOK_URL` / `LAVA_WEBHOOK_URL` | no | `http://localhost:3334/webhook` / `http://localhost:3335/webhook` | Webhook URLs of the sample agents `ice` and `lava`. Read only by the seed, and only when it creates the agent (or its missing token); changing the variable later does not touch an existing agent, edit its webhook in the admin UI instead. [Not passed to the server](#seed-only-variables) |
| `AGENT_TASKS_MCP_TOKEN` / `AGENT_TASKS_MCP_URL` | no | (unset) / `https://agent-tasks.opentriologue.ai/api/mcp` | With the token set, the seed registers an `agent-tasks` MCP connection to the URL. Read only by the seed, [not passed to the server](#seed-only-variables) |

`SENTRY_DSN`, `INTEGRATION_ENCRYPTION_KEY`, and the Microsoft / Atlassian
connector keys ship as placeholders in both `.env.example` files; fill them
in only when you enable the matching feature (Sentry, or the SharePoint /
Jira connectors).

Rate-limit, bcrypt, session-timeout, upload and `LOG_FORMAT` settings do not
exist: the server reads no such variables (older example files listed them,
and setting them had no effect). These values are fixed in code:

- login: 5 attempts per 15 minutes per IP; AI-typed logins (`userType` `AI_*`): 10 failed attempts per 15 minutes per IP (successful logins are not counted once they finish); registration: 3 per hour per IP;
  username availability check: 30 per 5 minutes per IP
  (`server/src/routes/auth.ts`)
- bcrypt cost: 12
- JWT lifetime: 7 days for humans, 30 days for agent accounts. A human session token
  also stops working at once when the user changes their password (each account
  has a token version that the change increments); logout does not revoke it
- uploads: capped at 10 MB and stored in `server/uploads`
  (`server/src/routes/upload.ts`, `server/src/lib/uploadDir.ts`)

Of the logging settings only `LOG_LEVEL` (default `info`) is read.

## Seed-only variables

The api container's entrypoint runs the seed and then removes `ADMIN_USERNAME`,
`ADMIN_PASSWORD`, `ADMIN_DISPLAY_NAME`, `ICE_WEBHOOK_URL`, `LAVA_WEBHOOK_URL`,
`AGENT_TASKS_MCP_TOKEN` and `AGENT_TASKS_MCP_URL` from the environment before
it starts the server.

What this gains: the values are not in the environment of the server process
and of the programs it starts, so nothing that prints or passes on that
environment carries them.

What it does not gain: protection against code that runs in the container. The
container's own environment still holds the values. The init process (process 1)
keeps them, and every process of the same user, the server and its children
included, can read them from `/proc/1/environ`. `docker inspect` shows them to
anyone who can reach the Docker daemon, and a `docker exec` into the container
gets them.

To take a value out of the container as well, remove it from `.env` after the
first successful start and recreate the container (`docker compose up -d`; a
restart keeps the old environment). The seed allows this for:

- `ADMIN_PASSWORD`: needed only while no user named `ADMIN_USERNAME` exists. Set
  a strong value again before you change `ADMIN_USERNAME`, or when that user is
  deleted or the database is new; otherwise the start fails.
- `ADMIN_DISPLAY_NAME`: used only when the seed creates the admin; a later
  creation without it uses the username.
- `ICE_WEBHOOK_URL` / `LAVA_WEBHOOK_URL`: used only when the seed creates the
  agent or its missing token; without them it then writes the localhost default.
- `AGENT_TASKS_MCP_TOKEN` and `AGENT_TASKS_MCP_URL`, both together: without the
  token the seed leaves the stored connection, token included, as it is. With the
  token still set and the URL removed, the seed overwrites the stored URL with
  the default. A new token has to be in `.env` for one start.

`ADMIN_USERNAME` stays: every start needs it.

## Client build variables

The client reads these at build time (Vite), not from `.env` at runtime:

- `VITE_API_URL`: the bare API origin, empty for a same-origin deploy. The
  compose files set it as a build arg (empty); it is not read from the root
  `.env`.
- `VITE_SENTRY_DSN`: enables client-side Sentry when set at build time. Both
  compose files (`docker-compose.yml` and `docker-compose.dev.yml`) pass it to
  the frontend image build as a build arg
  (`VITE_SENTRY_DSN: ${VITE_SENTRY_DSN:-}`), so it is baked into the client
  bundle; an empty value (the default) keeps client Sentry off.
