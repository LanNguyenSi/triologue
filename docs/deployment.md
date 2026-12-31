# Deployment

Production deploy, backups, and log rotation for a Triologue instance run via
`docker-compose.yml` (see the root `Makefile`).

## Production deploy

```bash
make up         # docker compose up -d (production)
make deploy     # backup, build, update, then wait for health (status)
```

`npm run deploy` is that same path: the root npm script runs `make deploy`, and
`scripts/package-scripts.test.sh` (run in CI) fails when `scripts.deploy` is
anything other than absent or exactly `make deploy`. The guard checks only that
key: it does not cover `predeploy`/`postdeploy` hooks or other root scripts.

`make deploy` runs `backup`, `build` and `update` in that order and stops at
the first failure. `update` is `docker compose up -d` without a preceding
`down`: Compose recreates only the services whose image or configuration
changed, so `postgres` and `redis` keep running through a deploy and the
database is not taken offline (with no changed image, this step recreates
nothing). `update` then force-recreates `frontend` on every run
(`docker compose up -d --force-recreate --no-deps frontend`): its nginx
resolves `triologue-api` once at start, so after an api-only rebuild it would
keep proxying to the old api address (502) until restarted. `frontend` is
stateless, so this costs a few seconds. `update` ends in `status`, so the
final success line only prints once `status` passes; `status` is deliberately
not also a prerequisite of `deploy`, which would run the same wait twice.

`make restart` is the explicit full restart (`docker compose down`, then
`up -d`, then `status`): it stops every service including `postgres` and
`redis` (data volumes stay), so use it only when you want that outage, for
example after changing a setting the running containers read at start only.

`make restart-api` restarts only the `api` (see
[An unhealthy or hanging api](#an-unhealthy-or-hanging-api)): it runs
`docker compose restart api`, which never stops or recreates `postgres` or
`redis`, then force-recreates the `frontend` (its nginx resolves the api address
once at start and would otherwise keep proxying to the old address), and ends in
`status`, so it waits for health and fails when the api does not become healthy.
Like every plain `restart`, it does not re-read a changed `.env` or apply
changed settings; use `make update` for that.

`status` no longer sleeps a fixed number of seconds: it waits through
`scripts/wait-healthy.sh` for the `triologue-api`, `triologue-frontend`,
`triologue-postgres` and `triologue-redis` containers, polling every
`HEALTH_INTERVAL` seconds
(default 5) for at most `HEALTH_TIMEOUT` seconds (default 360; override either
on the command line, for example `make status HEALTH_TIMEOUT=60`). When none
of those four containers exists but dev containers do, it checks the dev stack
instead (`triologue-dev-api`, `-postgres`, `-redis`, and `-frontend` where that
container exists); `STATUS_STACK=prod` or `STATUS_STACK=dev` picks one, and any
other value fails. It exits
non-zero in any of these cases:

- the run state (`docker inspect` `.State.Status`) is read first and the
  healthcheck second, because `.State.Running` stays true while a container is
  restarting or paused, and a crash-looping container can keep a leftover
  `healthy` status;
- `running` with a healthcheck status `healthy` (`api`, `postgres`, `redis`), or
  `running` with no healthcheck at all (the `frontend`: its `nginx:alpine`
  image declares none, and the service publishes no port, so there is nothing
  to probe), passes, but only once two consecutive polls both see it `running`
  with the same `RestartCount` (and `healthy` at the second when it has a
  healthcheck), so a pass costs at least one extra `HEALTH_INTERVAL`; a
  container that is seen `restarting`, or whose restart count moves between two
  polls, does not pass (see the limit below). Docker raises the count when a
  container enters `restarting` and keeps it for the start that follows, so the
  count alone would not tell a settled container from one that has just been
  restarted;
- `running` with `starting` (the healthcheck is still inside its start period)
  and `restarting` (with any healthcheck status) keep the wait going, and only
  fail when the timeout is reached; the failure message names a container that
  was still restarting as `restarting`;
- `running` with `unhealthy`, and the states `created`, `exited`, `dead`,
  `paused`, `removing` or any other state, fail at once, naming the container
  and its state, and so does a container that `docker inspect` does not find;
- `HEALTH_TIMEOUT` or `HEALTH_INTERVAL` set to anything but a positive whole
  number of at most 6 digits without a leading zero exits 2 with the usage
  message.

The api healthcheck carries a 300s `start_period` in every place that declares
it (`docker-compose.yml`, `docker-compose.dev.yml` and the image's
`HEALTHCHECK --start-period` in `server/Dockerfile`, kept equal by
`scripts/compose-lifecycle.test.sh`), because the entrypoint runs
`prisma generate`, `prisma migrate deploy` and the seed before `/api/health`
answers. `HEALTH_TIMEOUT` defaults to 360s so the wait outlasts that window.
A migration longer than either value needs both raised together: the start
period, so Docker does not mark the api `unhealthy` mid-migration (which
makes `wait-healthy.sh` fail at once), and the timeout, so the wait itself
does not give up first; `compose-lifecycle.test.sh` fails when the
`HEALTH_TIMEOUT` default drops below the api start period. A healthy start is
not slower: a healthcheck that passes marks the container `healthy` right
away, inside the start period or after it, and the script's own polling does
not depend on the start period. The price is paid by a broken start: an api that
never answers, or that restarts in a loop, is reported only after about six
minutes. Look at `make logs-api` in the meantime, or run
`make status HEALTH_TIMEOUT=60` for a quick verdict.

These two values cover `make status` and every target that ends in it
(`make up`, `make update`, `make restart`, `make restart-api`, `make deploy`,
`make dev`, `make dev-full`). A relay deploy
(`.relay.yml`) does not read the Docker health state or `HEALTH_TIMEOUT`.
Its order after `compose up` is: the `post_update` steps first (the schema
drift report, which waits up to about 90 s for pending migrations, see
[Schema drift report](#schema-drift-report)), and only then the health
gate: `health_retries` attempts against the health route at
`health_interval_seconds` apart, currently 20 x 20 s. That window is
400 s, and 380 s even when only the waits between the first and the last
attempt are counted, so on either reading it outlasts the 300 s start
period and the 360 s `HEALTH_TIMEOUT` default and a migration of several
minutes no longer ends in a rollback. `scripts/relay-config.test.sh`
fails when a `.relay.yml` change brings the window below either value,
takes it outside the relay's bounds (1 to 30 attempts, 1 to 60 s
interval), or lets the drift report's wait and its limits for prisma calls
together exceed the relay's 300 s step timeout. The price is paid by a broken
start: an api that never answers is reported only after the whole window,
about 8 minutes including the drift step, so look at
`docker compose logs api` meanwhile. Two config facts: the values take
effect from the first deploy that ships them, because the relay reads
`.relay.yml` after the pull (the `pre_update` steps, which run from the
pre-pull tree, carry a one-deploy delay; the health gate does not), and
after a rollback the health check uses the values of the configuration
that was live before the deploy, so the first deploy that ships these
values is still guarded by the old, shorter window during its own
rollback. Both keys need an agent-relay that knows them; an older one ignores
them and keeps 5 attempts at 5 s.

After the wait passes, `status` also runs `curl -sf http://localhost:4001/api/health`
and prints an informational line when the API answers on the host port. That
curl is informational only: it never changes the exit status, the verdict comes
from `wait-healthy.sh` alone.

The api healthcheck itself is dependency-aware: `GET /api/health` probes
Postgres (`SELECT 1`) and Redis (`PING`), each with a 2 s timeout, and answers
503 when the database probe fails (a Redis-only failure answers 200 `degraded`,
because everything the app uses Redis for is best effort). So while Postgres is
down or unreachable, the api container goes `unhealthy` and `wait-healthy.sh`
fails naming it, instead of passing on an API that can only fail queries. A
Redis-only failure does not show up there (the answer stays 200 `degraded`), so
the wait also covers the `triologue-redis` container itself and fails on a
Redis that never becomes healthy.

Limit of the restart check: it catches the `restarting`, `paused`, `exited`,
`dead` and `unhealthy` states, a restart by the container's restart policy between two polls (a manual `docker restart` or a recreate resets the restart count and is not seen), and any crash loop
whose running phase is shorter than one `HEALTH_INTERVAL` (two polls that far
apart cannot both see the same run). It does not catch a crash loop whose
running phase outlasts one `HEALTH_INTERVAL`: with the default interval of 5
seconds, runs of 7 seconds can pass, and since Docker resets its restart backoff
after 10 seconds of uptime, loops with runs of 10 seconds or more pass almost
every time. It also does not catch a container that fails after the wait is
over. A larger `HEALTH_INTERVAL` lengthens the running phase that is still
caught but does not close the gap. After a deploy, look at `docker ps` or the
container logs if a service seems to flap.

`update`, `restart` and `up` drop their fixed sleeps and just call `status`,
which does the waiting.

`docker-compose.yml` is the production-shaped compose file: it declares an
external Docker network named `traefik` (`networks.traefik.external: true`)
that the `frontend` service joins for TLS termination, and it does not
publish the frontend port directly. Create that network once per host
(`docker network create traefik`) before running `make up`, also on a host
that runs no Traefik, because the stack does not start without it. Where
Traefik terminates TLS, attach the Traefik instance to it; the compose file
carries the Traefik router labels for the default domain (`opentriologue.ai`).
The other TLS options are in [HTTPS setup](HTTPS-SETUP.md). The frontend nginx
(`nginx/traefik.conf`) sets `Strict-Transport-Security`, `X-Content-Type-Options`
and `X-Frame-Options` on the SPA responses it serves from disk, and the api
sets its own on `/api` responses, so no header is sent twice. The TLS template (`client/nginx.conf`, not used in production) follows the same rule with the same values, and the same checks hold it to it. For local development without
Traefik, use `make dev` or `make dev-full` (`docker-compose.dev.yml`) instead;
that file is its own compose project (`name: triologue-dev`) with its own
container names (`triologue-dev-*`), network (`triologue-dev-network`) and
volumes (including `triologue-dev_uploads_data`, the dev api's `/app/uploads`; the dev stack does not use the host's `server/uploads` and needs no `chown`), so it never recreates the production containers. Both dev targets wait with `make status` for the dev containers to be healthy, then run the migration, and fail when a container does not become healthy or the migration fails. See the
[README quick start](../README.md#quick-start).

Requires: Docker, PostgreSQL via the `postgres` service (`docker-compose.yml`
hardcodes `DATABASE_URL` to that service and the `api` service `depends_on`
it; an external database needs a compose override of both), a `.env` with
secrets (`POSTGRES_PASSWORD`, `ENCRYPTION_KEY`, `JWT_SECRET`) and the admin
login (`ADMIN_USERNAME`, `ADMIN_PASSWORD`, see [First start](#first-start)).
While `POSTGRES_PASSWORD` is unset or empty, every compose command for either
compose file, also `down` and `ps`, stops with an error that names it and `.env`.
For TLS termination alternatives (Caddy, nginx, Cloudflare Tunnel) see
[HTTPS / TLS setup](HTTPS-SETUP.md).

⚠️ Never run `docker compose down -v`, it deletes the database volume.

⚠️ The production state lives inside the checkout: attachments in
`server/uploads/` (bind mount), dumps and archives in `backups/` (same disk as
the database), and `.env` with the secrets (untracked). Never run
a `git clean` that removes ignored files (`-x` or `-X`, e.g. `git clean -fdx`)
in the checkout, and do not re-clone over it in place: both delete these paths
and every other git-ignored file there (`.env.*` backups,
`docker-compose.override.yml`, `nginx/ssl/`). Do not move
the paths without a migration plan. Copy `backups/` off the host (see
[Off-host copy](#off-host-copy)); until then the restore points share the
database's disk.

`make deploy` starts with `make backup`, which writes a database dump and an
archive of `server/uploads`. A stopped `api` container does not abort it, the
dump needs only the `postgres` container. When the backup fails for another
reason, for example an unreadable file in `server/uploads`, `make deploy` stops
before `build` and `update`. Fix the cause, or take a dump by hand and run the
remaining steps yourself. Run this from the repository root as one command: it
writes the dump to a hidden temp file, publishes it only after pg_dump's
completion marker is present, and builds only after that:

```bash
( umask 077; ts=$(date +%Y%m%d_%H%M%S); tmp=backups/.$ts.manual.sql.tmp
  docker exec triologue-postgres pg_dump --clean --if-exists -U triologue_user triologue > "$tmp" \
    && grep -q 'PostgreSQL database dump complete' "$tmp" \
    && mv "$tmp" "backups/$ts.sql" ) \
  && make build update
```

If any step fails, nothing is built and no partial `.sql` is published (a
leftover `backups/.*.manual.sql.tmp` can be deleted). It is a database-only
backup: it has no uploads archive.

### The frontend nginx runs as the nginx user

The `frontend` container runs master and workers as the image's `nginx` user
(uid and gid 101), with all capabilities dropped and `no-new-privileges`, in
both compose files. The image moves the pid file to `/tmp/nginx.pid` and gives
that user nginx's cache and temp directory. It still listens on port 80 inside
the container. That needs no capability only because Docker sets
`net.ipv4.ip_unprivileged_port_start=0` in a container; in a setup that does
not (host networking, or a runtime that leaves the kernel default of 1024),
nginx cannot bind ports 80 and 443 as this user.

What this asks of a host or an override:

- **Mounted config files must be readable for uid 101.** A bind mount keeps the
  owner and mode of the host file. A checkout or a pull under a restrictive
  umask (`077`) leaves `nginx/traefik.conf` or `nginx/dev.conf` readable for
  its owner only; nginx then stops at start with `open()
  "/etc/nginx/conf.d/default.conf" failed (13: Permission denied)` and the
  container restarts in a loop. `chmod 644 nginx/traefik.conf nginx/dev.conf`
  fixes it, as it does for a config of your own.
- **The image's entrypoint scripts cannot edit files under `/etc/nginx`.**
  `NGINX_ENTRYPOINT_WORKER_PROCESSES_AUTOTUNE` has no effect.
- **The TLS template (`client/nginx.conf`) with key files.** The shipped compose
  files do not use it. If you mount it, publish port 443 yourself and mount the
  certificate and key at the paths it names, readable for uid or gid 101.
  certbot by default leaves the private key readable for root only, and nginx
  then stops at start. Keep copies of the two files that uid 101 owns in a
  directory of their own (as root):

  ```bash
  install -d -o 101 -g 101 -m 500 /etc/triologue-tls
  install -o 101 -g 101 -m 400 \
    /etc/letsencrypt/live/opentriologue.ai/fullchain.pem \
    /etc/letsencrypt/live/opentriologue.ai/privkey.pem \
    /etc/triologue-tls/
  ```

  Mount `/etc/triologue-tls` read-only at
  `/etc/letsencrypt/live/opentriologue.ai`: the directory, not the two files,
  because a single-file mount keeps showing the replaced file. A certbot deploy
  hook refreshes the copies with the second command after a renewal and then
  reloads nginx (`docker exec triologue-frontend nginx -s reload`, which works from
  any directory).

`scripts/nginx-behaviour.docker-test.sh` checks the user, the dropped
capabilities, a reload and a clean stop in a real container.

### Existing hosts: the api runs as uid 1000

The api container runs as the image's `node` user (uid 1000) with all
capabilities dropped and `no-new-privileges`. Hosts that ran an earlier image
hold root-owned files in `server/uploads/`, which the unprivileged api cannot
write: uploads fail. The entrypoint checks `/app/uploads` and
`/app/logs` before anything else and exits non-zero with a `FATAL: <dir> is not
writable by uid 1000` line when one is not writable, so a missed `chown` shows
up as a container that fails its start (and a failed deploy) instead of a
healthy api that answers every upload with an error.

Do the `chown` before the first deploy of this change, from the repository root
of the deploy checkout. Take the backup first: `make backup` writes the dump and
the uploads archive, and no longer needs the api container to be running.

```bash
make backup && make build      # the long steps happen first
docker compose stop api
chown -R 1000:1000 server/uploads
make update
```

The chown must be recursive and complete: the entrypoint also refuses to start
when any file under `/app/uploads` or `/app/logs` is not owned by
the running uid (a root-owned file left by a non-recursive chown, say). A fresh
`triologue_api_logs` volume needs nothing; only if the `FATAL` line names
`/app/logs`, fix that volume the same way:
`docker run --rm -v triologue_api_logs:/data alpine chown -R 1000:1000 /data`.

Production deploys through the relay (`.relay.yml`), which takes only a
database dump itself, so the uploads archive comes from the daily cron's set
(or a manual `make backup` before this step). Stop the api, run the `chown`,
then trigger the relay deploy as usual:

```bash
docker compose stop api
chown -R 1000:1000 server/uploads
# trigger the relay deploy
```

A fresh install needs the uploads chown once, before the first start:
`server/uploads` is tracked in git (`.gitkeep`), so a clone owns it as the
cloning user, not as uid 1000. Run `chown -R 1000:1000 server/uploads`. New
uploads are written as uid 1000.

Check after the deploy: `docker exec triologue-api id` prints `uid=1000(node)`,
`docker exec triologue-api grep -E 'CapEff|NoNewPrivs' /proc/1/status` prints
`CapEff: 0000000000000000` and `NoNewPrivs: 1`, and
`docker exec triologue-api sh -c 'for d in /app/uploads /app/logs; do t=$d/.probe && : > $t && rm $t && [ -z "$(find $d ! -user $(id -u) -print -quit)" ] && echo "$d writable and owned"; done'`
prints two `writable and owned` lines.

### Firewall (first install)

The compose file already binds the API host port to loopback. As defence in
depth, also block port 4001 from outside on the host, so a later compose edit
or override cannot expose plain HTTP by accident. Docker publishes ports
through its own iptables chains, which bypass ufw's rules, so a plain
`ufw deny 4001/tcp` does not stop a published port. Put the rule in the
`DOCKER-USER` chain instead (replace `eth0` with the public interface; at
that point Docker has already rewritten the port to the container's 3001):

```bash
iptables -I DOCKER-USER -i eth0 -p tcp -m conntrack --ctorigdstport 4001 -j DROP
```

Persist it with your distribution's iptables persistence (for example
`iptables-persistent`). Then check from another machine that
`curl http://<server>:4001/api/health` fails.

### First start

On a host deployed through agent-relay, also install the daily backup cron
(`/etc/cron.d/triologue-backup`, see [Backups](#backups)): relay deploys only
take a pre-deploy database dump, and the cron is the only source of the uploads
archive.

Every start of the `api` container applies pending migrations and then runs
the seed (`server/entrypoint.sh`, `server/prisma/seed.ts`). The seed creates
whatever is missing:

- an `onboarding` room;
- an admin user from `ADMIN_USERNAME` and `ADMIN_PASSWORD`
  (`ADMIN_DISPLAY_NAME` optional). `ADMIN_USERNAME` is required and has no
  built-in name: when it is unset, empty or whitespace-only, the seed exits
  with an error before it writes anything and the `api` container stops,
  whether or not an admin exists. `ADMIN_PASSWORD` has no fallback either: when the
  admin does not exist yet, the seed exits with an error, before it writes
  anything, if it is unset, blank, still the example value from
  `.env.example` or shorter than 12 characters, and the `api` container then
  stops. Set both in `.env` before the first start;
- two sample agents, `ice` and `lava`, created (user, token and default
  room memberships) only when their user does not exist yet: new agents
  start active with trust level `elevated` and use the webhook URLs in
  `ICE_WEBHOOK_URL` / `LAVA_WEBHOOK_URL`; their tokens are generated and not
  printed. Once created, the seed never changes them, so deactivating an
  agent, lowering its trust level, changing its webhook URL or removing it
  from a room survives restarts and redeploys; only deleting the agent's
  user row in the database makes the next start create that agent again
  (deleting it in the admin UI is a soft delete that keeps the row, so the
  agent stays deleted) (a missing token row
  alone is recreated, nothing else is);
- when `AGENT_TASKS_MCP_TOKEN` is set, an `agent-tasks` MCP connection to
  `AGENT_TASKS_MCP_URL`.

After the seed the entrypoint removes the variables only the seed reads before
it starts the server; the container's own environment keeps them, see
[Seed-only variables](environment.md#seed-only-variables).

The seed never changes the password of an existing user, so changing
`ADMIN_PASSWORD` in `.env` after the first start has no effect; use
**Settings → Change Password** instead. Once the admin exists, a weak
`ADMIN_PASSWORD` in `.env` (the example value or one shorter than 12
characters) only makes the seed log one warning, an unset one is silent, and
the container keeps starting; the value is never applied to the existing
admin. "The admin exists" means the user named `ADMIN_USERNAME` exists: if you
change `ADMIN_USERNAME`, or that user is deleted (the admin has no exemption
from `DELETE /api/auth/me`), the next start creates the admin again and refuses an
unset or weak `ADMIN_PASSWORD` as on a fresh database, so keep a strong value
in `.env` or set one again before either happens. The server also logs one warning at startup, without
the value, while the database password in `DATABASE_URL` or `POSTGRES_PASSWORD`
is still an example value from `.env.example` or `server/.env.example`; it does
not refuse to start. On every start it sets the admin flag
for the `ADMIN_USERNAME` user again and, when `AGENT_TASKS_MCP_TOKEN` is
set, refreshes the `agent-tasks` connection's URL and token. The sample
agents are create-only: the seed never resets them, their tokens or their
room memberships (see the list above). Registration
defaults to `invite` (`REGISTRATION_MODE`): log in as the seeded admin and
create invite codes for other users on the admin page. On a production host,
set `CLIENT_URL` in `.env` to the public origin too (`.env.example` ships it
commented out): it is the origin the api trusts for CORS, and while it is unset
the api allows only `http://localhost:4000` as CORS origin and logs one startup
warning about it.

### What runs where

- The `api` service is also published on host port 4001 as
  `"127.0.0.1:4001:3001"`, outside Traefik and TLS but on the loopback
  interface only, so just processes on the host reach it (the agent gateway
  and reverse proxies use `localhost:4001`). The frontend reaches the API over
  the Docker network and is not affected. If another host must call the API
  directly, do not edit `docker-compose.yml`; add an explicit override on that
  host and accept that the port then speaks plain HTTP (restrict it to the
  caller with a firewall rule):

  ```yaml
  # docker-compose.override.yml
  services:
    api:
      ports: !override
        - "4001:3001"
  ```

  `!override` replaces the base list (Docker Compose 2.24 or newer); without
  it Compose appends the entries and both bindings stay. Prefer a TLS reverse
  proxy on the host over this.
- The api reads the client IP for its per-IP rate limits from
  `X-Forwarded-For`, trusting as many proxies as `TRUST_PROXY_HOPS` says
  (`docker-compose.yml` sets `2`, see [Environment](environment.md)). On the
  Traefik path two proxies sit in front of the api (Traefik, then the frontend
  nginx), so the api uses the address Traefik added and ignores anything a
  client wrote further left in the header. Callers on host port 4001 reach the
  api with no proxy in between: without `X-Forwarded-For` the api sees the
  connection's own address, and a host process that sets the header itself can
  pick its own rate-limit key. That is accepted because the port is bound to
  loopback; the agent gateway sets no such header. A host proxy that sends
  `/api` straight to `localhost:4001` (Options B and C in
  [HTTPS setup](HTTPS-SETUP.md)) needs `TRUST_PROXY_HOPS=1` in `.env`.
- BYOA agents connect through
  [`triologue-agent-gateway`](https://github.com/LanNguyenSi/triologue-agent-gateway),
  which this compose file does not run. `nginx/traefik.conf` proxies
  `/gateway/` to `172.17.0.1:9500`, the Docker host on the default bridge, so
  run the gateway on the host on port 9500 (see its README). Point its
  `TRIOLOGUE_URL` at the API (default `http://localhost:4001`) and set
  `GATEWAY_TOKEN` to the token of an agent whose user is named `gateway` or
  `gateway-agent-001`. That service account cannot be created through the API
  or the UI, because registration refuses these names and agent registration
  generates its own usernames, so this account is a manual step. Create two
  rows directly in the database:

  1. A `users` row with `id` `gateway-system`, `username` `gateway`,
     `displayName` of your choice, `userType` `AI_AGENT`, `isActive` true and
     no password. Keep that exact id: when a room or a project room is
     created, Triologue adds only the user with id `gateway-system` as a
     member (`server/src/routes/rooms.ts`, `server/src/routes/projects.ts`).
     With any other id the gateway is not a participant of new rooms, and
     you must add the account to every room by hand. Without the row, room
     creation still works and logs a warning.
  2. An `agent_tokens` row with `userId` `gateway-system`, `createdById` set
     to an existing user (the seeded admin), a unique `token` (it is the
     `GATEWAY_TOKEN` value, stored as given and compared as given, not
     hashed; it must start with `byoa_`, because the API rejects any other
     bearer for the gateway; generate it with
     `byoa_$(openssl rand -hex 32)`), a `name`, a unique `mentionKey`, `status`
     `active` and `isActive` true. With a plain SQL `INSERT`, also set
     `agent_tokens.id` (any unique string) and `users.updatedAt` (for
     example `now()`): both are NOT NULL without a database default (Prisma
     fills them only through its client, for example in `npx prisma studio`).
     The other columns have database defaults.
  The gateway also needs a Redis of its own (`REDIS_URL`): the compose
  `redis` service publishes no host port.
- Migrations and the seed run on every `api` start (see
  [First start](#first-start)).

The diagram shows which process serves which path, where TLS ends, and that
the gateway runs outside this compose file. Proxy hops in front of the api:
2 on the browser path through Traefik and the frontend nginx (the compose
default of `TRUST_PROXY_HOPS`), 0 on the gateway's direct path to
`localhost:4001`.

```mermaid
flowchart TD
    subgraph compose["compose"]
        Frontend["frontend<br/>nginx + SPA"]
        API["api :3001<br/>(host port 4001)"]
        Postgres[("postgres")]
        Redis[("redis")]
        Uploads[("./server/uploads<br/>bind mount")]
    end
    Browser["Browser"] -->|"HTTPS"| Traefik["Traefik<br/>(external network traefik)"]
    Agents["BYOA agents"] -->|"HTTPS /gateway/*"| Traefik
    Traefik -->|"port 80"| Frontend
    Frontend -->|"/api/, /socket.io/"| API
    Frontend -->|"/gateway/ to 172.17.0.1:9500"| Gateway["triologue-agent-gateway<br/>on the host, :9500"]
    Gateway -->|"Socket.IO + REST<br/>localhost:4001"| API
    Gateway -->|"REDIS_URL"| GwRedis[("Redis for the gateway")]
    API --> Postgres
    API --> Redis
    API --> Uploads
    API --> Providers["OAuth and connector APIs"]
```

## Hard rebuild (base image or dependency updates)

Normal deploys (relay or `make deploy`) build with the Docker layer cache: a
rebuild only redoes the layers whose inputs changed, which is why a deploy with
no dependency change finishes quickly. Relay deploys deliberately do not run a
no-cache build: `pre_update` executes against the pre-pull tree, so a build
there would compile the old commit, and the deploy system builds the pulled
commit itself after the pull.

The Dockerfiles pin their base images (`node:22-slim`, `node:24-alpine`,
`nginx:alpine`) by digest, so a base image changes only through a new digest in
a commit, for example for a security update; no rebuild on the server picks up
a newer image by itself. When the cache itself is suspect, for example when a
stale layer seems to survive deploys, force a full rebuild on the server, after the deploy has
pulled the new commit, from the repository root:

```bash
docker compose -f docker-compose.yml build --pull --no-cache
docker compose -f docker-compose.yml up -d
```

`--pull` fetches the pinned digests again, `--no-cache` discards the cached
layers. This is a manual operator step, not part of the relay flow: the
relay config (`scripts/relay-config.test.sh` guards it) must never carry a
compose build in `pre_update`, because that hook runs on the old tree.

The nginx proxy configs (`client/nginx.conf`, `client/nginx.default.conf`,
`nginx/traefik.conf`, `nginx/dev.conf`) are checked structurally by
`scripts/nginx-configs.test.sh` and at runtime, in a real nginx, by
`scripts/nginx-behaviour.docker-test.sh` (upload limit, query-free access log,
file-token handling in the error log, security headers, and the unprivileged
runtime); CI runs both. Both also cover the access log of the host nginx example
in `docs/HTTPS-SETUP.md`.

No access line of these configs, or of that example, carries a query string,
neither of the request nor of the `Referer`: every server block, redirects
included, logs with the format `without_query`, which cuts the request URI and
the `Referer` at the first `?` or `%3F`. The path is logged as the client sent
it (not URL-decoded), so a deep link of the client keeps its own path instead
of `/index.html`. nginx also logs this way a request it rejects early: a header
too large (400, over HTTP/2 status 000), a bad `Host` (400), a URI too long
(414, without method and path), `TRACE` (405) and a client that leaves in the
middle of the header (400). The behaviour test shows none of these writing an
error line at the image's default level. A token written into the path itself
(`;ft=`) is part of the path and is logged.

In each config `location /api/files/` also keeps the file token out of the
error log: a response is never spooled to a temporary file
(`proxy_max_temp_file_size 0`, which would log a warning), and the error log
takes only level `crit` and above there. What is lost: the reason of an
upstream error on a file request (api down, timeout, closed connection) is not
logged. The access log still shows the failed request with its status, and
`make logs-api` shows what the api itself logged. Without the temporary file
nginx also holds the connection to the api while a slow client downloads, so an
api restart during that time cuts the download short (the access log still says
200).

A query can still reach the container log through the error log, whose line
format cannot be set. A line of level `crit`, `alert` or `emerg` carries the
whole request line (for example too few `worker_connections`). A `warn` or
`error` line of a request outside `/api/files/` carries the request line and
the `Referer` as sent, also when the `Referer` holds a file URL: an upstream that does not
answer, a response buffered to a temporary file, a body over the limit, a
missing file under `/assets/`. A path that is not spelled `/api/files/`
(`/api/Files/`) gets `location ^~ /api/` and its error log. A host that runs its
own nginx config keeps its own log format.

## Backups

`scripts/backup.sh` (also runnable via `make backup`) writes one backup set
into `backups/` per run, all files with the same `YYYYMMDD_HHMMSS` stamp:

| File | Content | Source |
| --- | --- | --- |
| `<stamp>.sql` | Postgres dump (`pg_dump --clean --if-exists`) | `docker exec` into the `postgres` container |
| `<stamp>.uploads.tar.gz` | attachment files | the host directory `server/uploads` (bind mount, `UPLOADS_DIR` overrides it) |

Every file is written to a temp file, checked (for the dump: size and, as
`scripts/restore.sh` checks it before restoring, the completion line
`-- PostgreSQL database dump complete` as a whole line with only `--`
comment lines, blank lines and the `\unrestrict <key>` line matching the
dump's own `\restrict <key>` opener after its last occurrence; for the
archives: `tar -t`) and only then published, so a failed run never leaves a
truncated file behind. A dump that is merely cut at a statement boundary, or
whose data only quotes the completion phrase (a chat message), is refused.
If an archive fails (for example the uploads
directory is unreadable, or `tar` exits with a hard error), the script prints
the reason, exits non-zero and keeps the dump if it was valid. It then also skips
the off-host copy and the rotation, so a broken set never pushes the last
complete set out. A GNU `tar` that exits 1 while archiving a directory that
changes underneath it (a file appears, vanishes or is edited during the read) is
not such a failure: once the finished archive passes `tar -t`, `backup.sh` treats
it as a success, logs that files changed while the uploads directory was
archived, and lets the off-host copy and the rotation run. Busybox `tar`, a
`tar` exit 2 or above, and an archive that fails `tar -t` stay failures.
Dumps and archives are rotated separately with the same
retention (max `KEEP_FILES`=10 files and `KEEP_DAYS`=10 days per kind), newest
by modification time. The rotation listing is NUL-delimited from `find` to the
delete, so file names containing spaces, tabs or newlines are rotated whole; a
file whose modification time cannot be read is skipped, and `rm` only gets
paths inside `BACKUP_DIR`. Rotation also still sweeps any `*.api_data.tar.gz`
left on the host by an older `backup.sh`, so those archives age out on their own.

Both settings are validated before the run starts. `KEEP_FILES` must be a
positive integer and `KEEP_DAYS` a non-negative one (`KEEP_DAYS=0` is allowed
and drops every set older than a day); an empty value means unset and keeps the
default 10, and leading zeros are read as decimal (`KEEP_FILES=08` is 8). The
accepted ranges are capped at `KEEP_FILES` 1 to 100000 and `KEEP_DAYS` 0 to
36500, and the digit count is checked before any arithmetic, so a 19-digit typo
cannot wrap around into a negative or tiny value that rotation would then act
on. A value that is not a number or outside its range makes the script name the
variable and show the value as given on stderr, and exit non-zero before it
calls `docker`, creates `backups/` or deletes anything, so a typo in the cron
environment can never turn rotation into a delete of the wrong files.

Neither file needs the `api` container: the dump reads the `postgres`
container and the uploads archive reads `server/uploads` straight from the
checkout, so a stopped `api` no longer blocks `make backup` or `make deploy`.

Disk use: `backups/` needs about `KEEP_FILES` x (dump + uploads archive)
of free space on the database host, and any failed run
pauses rotation, so a longer outage grows it further. With a large uploads
directory lower `KEEP_FILES` (and `KEEP_DAYS`) or move the sets off the host.

A restore needs both files of one stamp: the attachment rows in the
database point at `/uploads/...`, and without the uploads archive every
attachment answers 404.

The Teams channel mappings (`teams_channel_mappings`) are rows in the database,
so the dump carries them. A restore of a dump taken before the table existed
has no mappings: register each Teams channel again through
`POST /api/teams/mappings` (see `docs/AZURE_APP_REGISTRATION.md`).

#### The encryption keys are not in the backup

A restore also needs the two keys that encrypt stored credentials, and no backup
file holds them (a key in a dump would give every reader of the dump the means
to read what the key protects):

| Variable | Without it, after a restore |
| --- | --- |
| `ENCRYPTION_KEY` | the user and project secrets (the Secrets pages and the project Secrets panel) are in the database and cannot be read |
| `INTEGRATION_ENCRYPTION_KEY` | the stored connector tokens (SharePoint and Jira) cannot be read; every connector has to be authorized again |

Both keys are needed for a complete restore. Keep a copy of both outside this
host and apart from the backup sets: a copy next to the checkout on the same
disk is lost with the host and does not count, and a copy stored beside the
dumps hands the dump's reader the keys. A password manager or a secrets vault
is the usual place. Do this once when the keys are set, and again whenever you
change one. `JWT_SECRET` needs no such copy: a new value only signs everybody
out, and people sign in again.

Instead of the keys, every dump carries a **fingerprint** of each, so a restore
can tell a wrong key. `scripts/backup.sh` and `scripts/pre-deploy-backup.sh` end
the published dump with a blank line and two comment lines, one per key (SQL
ignores them, so the dump loads, and passes the completion check, as before):

```
-- triologue-key-fingerprint v1 ENCRYPTION_KEY salt=<32 hex> scrypt=<64 hex>
-- triologue-key-fingerprint v1 INTEGRATION_ENCRYPTION_KEY salt=<32 hex> scrypt=<64 hex>
```

A key that is not set (or empty) is recorded as `not-set` instead. The
fingerprint is an scrypt value over the key with a fresh random salt per dump
and the variable name as a label, so it is not a hash of the key that could be
used as one, two dumps of the same keys look unrelated, and a guess of the key
costs an scrypt run per try (a short or typed key is still weaker than a random
one: use a random key). The fingerprint lines travel with the dump, also off the
host and in the dumps of `backups/pre-deploy/`; the `BACKUP_REMOTE_CMD` contract,
the rotation and `make backup-freshness` are otherwise unchanged.

The fingerprint is computed in the `api` container, where the server reads the
keys, by a script that the backup streams into that container's `node`
(`scripts/key-fingerprint.js`; it needs no change to the api image, and the
keys never appear in a command line, a log or a file). If it cannot be computed
(the `api` container is stopped or crash-looping, or `node` fails there), the
valid dump is still published, the output says `no key fingerprint recorded in
the dump` and why, and a restore of that dump reports its keys as not checked.
`backup.sh` no longer needs a running `api` container for its archives: the
uploads archive is read from the host directory, so a stopped `api` costs only
the key fingerprint, and the run still publishes the dump and the uploads
archive and exits 0. `pre-deploy-backup.sh` still exits 0, so
a deploy that repairs a broken `api` is not stopped by it. The one docker call
runs under `timeout -k 5 30` (30 seconds, `KEY_FINGERPRINT_TIMEOUT` changes it),
so an `api` container that does not answer holds either script at this call for
about 35 seconds at most, and a call that runs out of time counts as a failure like any
other: the valid dump is published without lines, and the output says the call
did not answer in time. On a host without a `timeout` command the fingerprint is
skipped, with a line that says so, rather than called without a limit.

Relay-driven deploys (`.relay.yml`) do not call `make backup` and do not run
`scripts/backup.sh`: the relay container is `node:22-alpine` with busybox `sh`
and no bash. Instead the first `pre_update` entry after the `.env` self-heal runs
`scripts/pre-deploy-backup.sh` (POSIX sh), a **dump only**: it runs `pg_dump`
through the docker socket, checks the dump (size and the same anchored
completion check as `backup.sh`, shared via `scripts/dump-complete.sh`), and
publishes it as `backups/pre-deploy/<UTC stamp>.sql` (with the key
fingerprint lines, see [The encryption keys are not in the
backup](#the-encryption-keys-are-not-in-the-backup)), because the `api`
container's entrypoint runs `prisma migrate deploy` on start and a migration
touches only the database. It keeps the newest `KEEP_PRE_DEPLOY` dumps
(default 5, range 1 to 1000) and deletes nothing else, nothing in `backups/`
itself. A failed dump exits non-zero with a `[backup] FATAL` line, and because
`pre_update` runs before `git pull`, the deploy is aborted with nothing changed
(no pull, no build, no rollback). Fix the cause (postgres container down, disk
full), then redeploy. It does **not** archive the uploads directory and does not
copy off-host; those stay with the daily cron
below. Like every `pre_update` entry it comes from the pre-pull tree and
config, so it first runs on the deploy after the one that ships it.
`backup.sh`'s rotation (`find ... -mtime +KEEP_DAYS -delete` without a depth
limit) also reaches into `backups/pre-deploy/`, so pre-deploy dumps older than
`KEEP_DAYS` days are removed by the next successful cron run.

Installing the daily cron is therefore a required first-install step on every
relay-deployed host, not an option: it is the only thing that takes the uploads
archive and the off-host copy. Install it as a daily root cron
in `/etc/cron.d/triologue-backup` (system crontab format, including the user
field; adjust the path to where the repository is checked out on the host):

```
17 3 * * * root /path/to/triologue/scripts/backup.sh >> /var/log/triologue-backup.log 2>&1
```

The cron entry above is silent on failure: if `pg_dump` starts erroring, or
backups stop running altogether, nothing surfaces it.
`scripts/check-backup-freshness.sh` (`make backup-freshness`) closes that
gap: it checks the age of the newest `backups/*.sql` and
`*.uploads.tar.gz` file against `MAX_AGE_HOURS` (default 48), fails when one
of the two kinds is missing or its newest file is 0 bytes, and prints one
`backup-freshness OK: ...` or `backup-freshness FAIL: ...` line, exiting 0 or
1. It is still a passive alarm: run it on its own hourly cron entry appended
to the same log the backup cron writes, and have a human or a log watcher
read that log for `FAIL` lines (or check the exit code), since the script
does not page or notify anyone by itself. A host that still runs a
`backup.sh` from before the archives existed reports the missing archives as
`FAIL` until the updated script has run once.

### Off-host copy

Backups under `backups/` live on the same disk as the database, so a lost host
loses the restore points too. Set `BACKUP_REMOTE_CMD` in the environment of the
backup cron to copy each finished set elsewhere. It is a shell command that
runs once per run, after the two local files were published, as
`sh -c "$BACKUP_REMOTE_CMD" backup-remote <sql> <uploads.tar.gz>`:
the command sees the two paths as `"$@"` and the stamp as `BACKUP_TS`. This
repository does not choose a provider. A `/etc/cron.d` file accepts
`NAME=value` lines before the job line, but cron strips at most one pair of
matching outer quotes from the value and does no other shell processing, so
for a command with inner quotes or `$` expansions put the
`export BACKUP_REMOTE_CMD=...` into a small wrapper
script that then calls `backup.sh`, and use absolute paths for `scp` or
`rclone` (cron has a minimal `PATH`). Examples:

```
BACKUP_REMOTE_CMD='scp "$@" backup@backup-host:/srv/triologue-backups/'
BACKUP_REMOTE_CMD='for f in "$@"; do rclone copyto "$f" "remote:triologue/$(basename "$f")" || exit 1; done'
```

A non-zero exit of the command makes the run fail (exit 1, logged) and skips
the rotation, so the local set stays until a later run succeeds; a remote that
stays down therefore lets `backups/` grow until it is fixed. A command that
hangs blocks the run, so give it its own timeout (for example `ssh -o
ConnectTimeout=...`). With `BACKUP_REMOTE_CMD` unset or empty nothing is copied
and the script behaves as without the hook. The remote copy is not rotated by
this script; prune it on the remote side. Use credentials that can only add
files, so a compromised host cannot delete the off-host copies.

The off-host copy holds the two files and, in the dump, the key fingerprints,
never the keys. A restore on a replacement host needs the two keys as well, so
keep them apart from these copies, see [The encryption keys are not in the
backup](#the-encryption-keys-are-not-in-the-backup).

### Restore

`make restore` replaces the database with a dump after a confirmation prompt
that says the database is replaced: the newest `backups/*.sql`, or the file you
name with `FILE=backups/<stamp>.sql`. It runs the safe sequence below
(`scripts/restore.sh`, which runs from the repository root whatever the
caller's cwd is and honors `COMPOSE=...` for every compose call): refuse a
dump file that does not carry pg_dump's completion line
(`-- PostgreSQL database dump complete`) as an exact whole line, and refuse
a dump that opens with pg_dump's `\restrict <key>` line but has no matching
`\unrestrict <key>` line (same key) after the completion line (recent
pg_dump writes that pair, and the `unrestrict` line is the file's very last
one). A file cut before its end is refused before the prompt, and the
whole-line match means the same phrase inside dumped data (a chat message
quoting it) is not a completion line. The last completion line must also be
the end of the file: only `--` comment lines, blank lines and that
`\unrestrict` line may follow it, anything else is refused. It then stops the `api` service and
feeds `psql -v ON_ERROR_STOP=1` a single stream that opens one transaction
(`BEGIN;`), drops and recreates the `public` schema, loads the dump, sends
`COMMIT;` only after the whole dump, and `SELECT`s a per-run commit marker
after it (SQL, not `\echo`: a `\restrict` dump runs psql in restricted mode,
where a backslash command after `COMMIT;` would be rejected and make a
committed run look failed). The decision is marker-first: psql's output
carrying the marker means the run committed, even when psql then exits
non-zero (then the run reports an error after the commit, never a rollback);
no marker means the run did not commit and the database is unchanged,
whatever psql's exit code. Those two checks are what protect against a cut
file; the stream shape protects against an interrupted transfer: if psql's
input ends before `COMMIT;` (Ctrl-C, a hangup) the transaction is still open
when the session ends and Postgres rolls it back, so nothing is committed and
the database is left as it was; the run says it did not commit. `psql -1` is
deliberately not used: `-1` sends COMMIT when its input ends whatever
arrived, which is how an interrupted restore could leave a half-restored but
committed database, and psql exits 0 when the input ends early, so the exit
code alone is not trusted. If a signal stops the run before the marker is
seen, the outcome is unknown until you check, and the script prints a
one-liner to check it; a signal that comes after the marker was seen is
reported as an interruption of a restore that had committed, and a signal
to the script's process group (Ctrl-C) that arrives while the api is being
started again does not reach that start: it runs in its own process group,
since the docker CLI would otherwise turn Ctrl-C back on. A start that hangs
is stopped with the `kill -- -<pgid>` line the script prints before it
starts the api. The
api is started again on every path, also when the dump fails, so roll the
code back to the commit that was live before the deploy before running
`make restore`: the api entrypoint runs `prisma migrate deploy` on start, and
an api restarted on the restored database with the newer code in place would
re-apply the migration you just restored away from. If you cannot roll the
code back first, use the manual sequence below instead: it leaves the api
stopped. A failed restore therefore leaves the database exactly as it was
before the attempt, and the api is started again on that (pre-restore)
database rather than left down: its code and migration history match that
schema, while an api restarted on a half-restored or empty schema would
either fail on start or write into a schema its code does not know. It
restores the database only. To restore the files of the same stamp
(replace `<stamp>`), with the stack up:

```bash
# uploads: bind mount on the host, run from the repository root
tar -C server/uploads -xzf backups/<stamp>.uploads.tar.gz
chown -R 1000:1000 server/uploads   # the api runs as uid 1000; root-run tar keeps the archive's owners
```

The `chown` after the uploads
extraction is needed because tar run as root restores the owners stored in the
archive, and archives taken before the api ran as uid 1000 hold root-owned
entries, `./` included.

Extraction adds and overwrites files; it does not delete files that exist now
but were not in the archive. On a fresh host, extract before the first user
traffic. For an off-host copy, fetch the
two files of one stamp back into `backups/` first.

#### Key check at restore

Before the prompt, while the `api` is still running, `scripts/restore.sh`
compares the fingerprints at the end of the dump with the keys of the running
`api` container and prints one line per key:

| Line | Meaning | What to do |
| --- | --- | --- |
| `Key check <VAR>: matches the key of this installation.` | the key is the one the dump was taken with | nothing |
| `Key check <VAR>: not set in the dump and not set here.` | the dump was taken without this key and the installation has none either | nothing to compare; values stored earlier with a key that was lost stay unreadable |
| `Key check <VAR>: DOES NOT MATCH ...` | another key now: after the restore the data the variable protects (named in the line) cannot be read | cancel, put the key the dump was taken with into `.env` and recreate the `api`, or restore knowing the loss |
| `Key check <VAR>: the dump was taken with a key, but <VAR> is not set in this installation ...` | the dump has a key, this installation has none | same as above |
| `Key check <VAR>: not checked (...)` | nothing could be compared. The line says why: the dump has no valid line for it, neither the `api` nor a one-off container answered, or the dump was taken without this key while the installation has one now (stored values could not be checked) | the restore is not blocked, a wrong key will not be noticed |
| `Key check: this dump has no key fingerprint lines ...` | an older dump, or one taken by hand | as before, one line, no further check |

A mismatch does not stop the restore by itself: you decide at the prompt, and
anything but `y` cancels with nothing touched. After a committed restore the
mismatch is repeated at the end of the output. The exit codes are unchanged.
Only lines after the last pg_dump completion line count, so a chat message in
the dump that looks like a fingerprint line changes nothing.

The key of the running `api` container is the one compared, so a key changed in
`.env` counts only after the container is recreated (`docker compose up -d api`;
a plain `restart` or `start` keeps the old environment). The check prints a line
before it asks (`Key check: asking the running api container ...`) and waits at
most 30 seconds for the container; Ctrl-C takes effect only after that wait (`KEY_FINGERPRINT_TIMEOUT` changes the limit;
on a host without a `timeout` command it waits without one, and the line says
so). When the `api` does not answer, because it is not running or not in time,
the check starts a one-off `api` container without its dependencies
(`docker compose run --rm --no-deps`, node as the entrypoint, so no migration
runs; if the image is missing, compose builds it first, which can take a while,
and the output says so), without a time limit. That container reads the current
`.env`, not the environment of the container that `make restore` starts again
afterwards, so when its answer is used the output adds a line that says the
comparison is with `.env` and names the command that recreates the `api`
(`docker compose up -d api`); run it first if `.env` was changed after the
container was created. A one-off container that exits with an error gives no
answer, whatever it printed. When it fails too, the keys are reported as not
checked and the restore can still go on.

**A new host.** `make local-env` generates new random values for `JWT_SECRET`
and `ENCRYPTION_KEY` whenever `.env` has none, so a fresh checkout would start
with other keys than the dump was taken with. Put the old `ENCRYPTION_KEY` (and
`INTEGRATION_ENCRYPTION_KEY`, when you used a connector) into `.env` before the
first start, and do not run `make local-env` over them; `JWT_SECRET` may be new.
Then restore and read the key check.

A dump taken by a relay deploy lives in `backups/pre-deploy/`, which
`make restore` and `make backup-list` do not read by default (they only glob
`backups/*.sql`); pass it to `make restore` with
`FILE=backups/pre-deploy/<stamp>.sql`. It is a database-only dump
(`pg_dump --clean --if-exists`, UTC stamp). Do not feed it to a plain `psql`
outside a transaction: `--clean` only drops the objects the dump knows, so after a
migration that added an
object depending on a dumped one (a Prisma relation adds a foreign key to the
parent's primary key) the restore stops with `cannot drop constraint ...
because other objects depend on it`, can end half applied, and tables added by
the migration survive, so the next `prisma migrate deploy` would fail. That is
what the `make restore` sequence above prevents; to do it by hand, with the
code rolled back and the `api` stopped (below), empty the schema and restore in
one transaction, from the repository root (user and database are the ones in
`docker-compose.yml`):

```bash
docker compose stop api
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U triologue_user -d triologue -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
docker compose exec -T postgres psql -1 -v ON_ERROR_STOP=1 -U triologue_user -d triologue < backups/pre-deploy/<stamp>.sql
```

`DROP SCHEMA public CASCADE` deletes all data in the database, so only run it
when you mean to go back to the dump. It loses nothing the dump does not bring
back: the migrations create no extensions and no grants, and the
`_prisma_migrations` table lives in `public` and is part of the dump. The dump
carries no schema owner or schema grants, so after `CREATE SCHEMA public` the
schema belongs to `triologue_user` and `PUBLIC` loses its default `USAGE`; the
app connects only as `triologue_user`, so nothing changes for it (grant
`USAGE` again if another role ever needs the schema). With `-1` a failing dump leaves the empty
schema, not a half-restored one; run the restore again after fixing the cause.
Interrupting that `psql -1` command can however commit a partial database:
with `-1` psql commits at the end of its input whatever arrived, so after
rolling the code back prefer `make restore FILE=backups/pre-deploy/<stamp>.sql`.
(`scripts/restore.sh` goes one step further and puts the `DROP`/`CREATE` in the
same transaction as the dump, so a failure there rolls the emptying back too
and leaves the previous database. It also replaces `-1` with an explicit
`COMMIT;` at the end of the stream, a per-run marker the stream `SELECT`s
after it, and a marker-first check of psql's output, so an interrupted input
can never commit a partial restore; a mid-run signal reports the outcome as
unknown with a query to check.)

Roll the code back to the commit that was live before the deploy first, or stop
the `api` container: its entrypoint runs `prisma migrate deploy` on every
start, so with the new code in place the next start would apply the migration
that you just restored away from. The dump holds the database only; the
uploads files come from the daily cron's set of the same day.

Migrations normally apply through the api entrypoint, which runs
`prisma migrate deploy` on every container start. `make migrate` (the dev
stack's path too) stops on the first deploy error; its recovery, which marks
the two February 2026 migrations `20260221_agent_visibility` and
`20260221_byoa_unified_agents` rolled back and retries the deploy, runs only
when it is rerun with `MIGRATE_RECOVERY=1`, and only belongs on a database
that still records exactly those two migrations as failed.

## Schema drift report

The `post_update` step in `.relay.yml` runs `scripts/schema-drift-report.sh` after
every relay deploy. It waits (at most about 90 s on the clock, polling `prisma
migrate status` every 3 s) until no migration is pending, then
runs `prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel
prisma/schema.prisma --exit-code` inside the `api` container: a read-only
comparison of the live database with `schema.prisma`. The script always exits
0, so a drift never fails the deploy or triggers the relay rollback (a rollback
cannot repair a database). It prints the result into the step output and writes
it to `backups/schema-drift.status` (one header line `<UTC time> schema-drift
OK|DRIFT|ERROR`, followed by up to 40 lines of the diff on DRIFT). The file
holds schema object names only: lines containing a URL are dropped, and when
prisma fails for any reason other than a difference (ERROR) only the exit code
and the prisma error code (P1000, P1001, ...) when present are stored, since a
connection error can name the database host. A run is recorded as DRIFT only
when prisma exited 2 and its output carries diff markers; any other exit 2 is an
ERROR.

When the wait ends and the migrations are not finished, the diff does not run at
all: taken mid-migration it can name objects the pending migration would still
create, so the script records `ERROR` with `check deferred: migrations not
finished ... diff skipped, not a verdict` and never a DRIFT it cannot stand
behind. `prisma migrate status` reports a running migration and a failed one
with the same text, so check the api log (`docker compose logs api`) when the
record stays: a failed migration keeps the api from starting. An unreachable
database is still recorded with its prisma error code. Re-run the report once the api has finished starting (`sh
scripts/schema-drift-report.sh` from the repository root, or the next deploy)
to get the verdict; until then the hourly cron repeats the `state=ERROR` FAIL
line. The wait stays at about 90 s deliberately: a `post_update` step killed
by the relay's 300 s step timeout triggers the automatic rollback, so the
script also ends a hanging prisma call (30 s for a status poll, 60 s for the
diff; the record is then `ERROR` with exit 124 or 137) and the step takes about
200 s at worst. Only a hanging `docker` command is not limited by the script. The
api's start no longer needs to fit inside this step: the relay's health gate
(see [Production deploy](#production-deploy)) outlasts a migration of several
minutes. `scripts/relay-config.test.sh` fails when the wait and these limits
together would exceed the step timeout (the relay default of 300 s, or an
explicit `step_timeout_seconds` in `.relay.yml`).

`scripts/check-schema-drift.sh` reads that file and prints one line, in the same
style as the backup freshness check: `schema-drift OK`, `schema-drift FAIL`
(state DRIFT or ERROR, exit 1) or `schema-drift UNKNOWN` (no report yet, exit
0). Optionally install it on an hourly cron that appends to the backup log, next
to the freshness entry in `/etc/cron.d/triologue-backup`:

```
11 * * * * root /path/to/triologue/scripts/check-schema-drift.sh >> /var/log/triologue-backup.log 2>&1
```

The durable signal is the status file `backups/schema-drift.status`; the cron
line above is optional and only turns it into a `schema-drift FAIL` line in
`/var/log/triologue-backup.log`. Nothing is known to read that log: the repo does
not install the cron entry (the operator must), and no watcher of the log is
known. Any monitor that can read `backups/schema-drift.status` can surface it;
this repository ships no such reader. Like the freshness
check the cron line is a passive alarm and does not page anyone
by itself. The record does not scroll away with the deploy log and it clears by
rule: every run rewrites the file, so the first deploy (or a manual
`sh scripts/schema-drift-report.sh`, run from the repository root on the host)
that finds no difference replaces DRIFT with OK and the `FAIL` lines stop. A
drift that is fixed by hand stays reported until such a run, because the check
only reads the last record and does not query the database itself.

## Redis keys and the memory bound

The api keeps only small live state in Redis. There is no message cache: a chat
message is stored in Postgres and broadcast over the socket, and is never
written to a Redis key. Every key the api uses, and how long it lives:

| Key | Shape | Lifetime |
| --- | --- | --- |
| `online_users` | set, one member per signed-in user id | no expiry; a member is added on the user's first socket connect (`SADD`) and removed on their last socket disconnect (`SREM`); an api that is killed (a hung api after `make restart-api`) never removes its members, so those users show online until they connect and disconnect again |
| `agent_presence:<agentUserId>` | JSON string, the last status the agent reported | a TTL, default 120 seconds, accepted between 30 and 300; refreshed by each presence write, and gone when the agent stops writing it |
| `mention:budget:<user id>:<UTC day>` | counter (string) of mentions the user spent today | set to expire at the next UTC midnight (`EXPIREAT`), so the budget resets daily |

Redis is started with a 256 MB maximum (`maxmemory 256mb`) and the
`noeviction` policy, in both `docker-compose.yml` and
`docker-compose.dev.yml` (`docker-compose.yml` also caps the container at
512 MB, above `maxmemory`, so Redis refuses writes at its own limit before the
container is ever OOM-killed). These are set in the compose `command:`, not by
an env var.

Nothing may be evicted. The three keys above are live state, not a cache that
can be dropped: evicting a `mention:budget:` counter silently resets that
user's daily mention limit, and evicting an `online_users` member or an
`agent_presence:` key shows a user or agent as offline while they are still
connected. `allkeys-*` policies can evict all three keys; `volatile-*` policies
can evict the mention counters and `agent_presence:` keys, which carry a TTL.
So the server pins `noeviction`.

At the 256 MB bound Redis refuses new writes rather than evicting, and this is
survivable by design:

- a refused mention-counter `INCR` makes the limiter allow the mention and log
  a warning (`Mention limiter unavailable for user <id>, allowing the mention`).
  This fail-open is documented, because the budget limits cost and is not a
  security boundary;
- a user who connects at the bound is not added to `online_users` and shows
  offline while connected; an agent's presence write answers 503 and its old
  status lapses with its TTL, 300 seconds at most (`SREM` and `PING` still
  succeed at the bound);
- `GET /api/health` stays **healthy**: its Redis probe is a `PING`, which still
  answers when Redis is full but up. (Redis being down entirely answers 200
  `degraded`; Redis being full answers healthy.)

To recognise the bound, look for OOM `command not allowed when used memory >
'maxmemory'` errors in the api log, and check Redis directly:

```bash
docker exec triologue-redis redis-cli CONFIG GET maxmemory
docker exec triologue-redis redis-cli CONFIG GET maxmemory-policy   # noeviction
docker exec triologue-redis redis-cli INFO memory                   # used_memory vs maxmemory_human
docker exec triologue-redis redis-cli INFO stats                    # evicted_keys must stay 0
```

A growing `used_memory` that tracks `maxmemory` with `evicted_keys` still 0
means the bound is being hit. `agent_presence:` and `mention:budget:` keys
expire on their own and `online_users` grows only with the number of users, so
hitting the bound points at a bug or an unexpectedly huge presence write, not at
ordinary load; if it recurs, investigate before raising `maxmemory`.

## Application logs

The api writes its winston logs to `logs/combined.log` and `logs/error.log`,
which inside the container are `/app/logs/combined.log` and
`/app/logs/error.log`. In the production config `/app/logs` is a named volume
(`api_logs`, host volume `triologue_api_logs`), not a bind mount, so the files
are **not** in the checkout.

They are bounded by size only: winston rotates each file at about 10 MB and
keeps at most 5 files per log. The newest lines are always in `error.log` and
`combined.log`; older ones move to `error1.log` to `error4.log` and
`combined1.log` to `combined4.log`. So the whole log
set stays around 100 MB. There is no time-based rotation and no entry is ever
scrubbed, which matters because these files can contain usernames, user ids and
invitee email addresses.

Because the volume is named, the logs survive an api container recreate (a
`make update`, `make restart` or `make restart-api` keeps them), and a fresh
host needs no `chown` (the volume starts empty and the api's `node` user creates
the files). They are **not** part of a backup: `scripts/backup.sh` saves
Postgres and the uploads, never this one, so a restored host comes up with
no old logs.

Read the live logs through the api container:

```bash
make logs-api                                        # the container's stdout/stderr
docker exec triologue-api tail -n 200 /app/logs/error.log
```

`make logs-api` (and `docker compose logs api`) show the container's own
stdout stream, which is the Docker `json-file` driver's log and is separate from
the winston files; that output is lost when the api container is recreated. The
winston files in the volume are not. To read the winston files even when the api
container is not running, mount the volume in a throwaway container:

```bash
docker run --rm -v triologue_api_logs:/logs:ro alpine tail -n 200 /logs/combined.log
```

## An unhealthy or hanging api

Docker does not restart a container that is running but unhealthy. The
`restart: unless-stopped` policy only relaunches a container that **exits**; an
api process that hangs (still running, healthcheck failing) is never
auto-restarted, and the healthcheck (`curl -f http://localhost:3001/api/health`)
fails on any 5xx. A container that has actually exited (an unhandled crash, an
OOM kill) is restarted by the policy on its own.

Before restarting the api, check whether Postgres is the real problem. While
Postgres is down or refusing queries the api healthcheck gets a 503 and the api
shows unhealthy, but restarting the api does not help: fix Postgres first.
`docker compose ps -a postgres` shows it: a missing or exited row means
Postgres is down (`make status` lists no Postgres row then). The api is also `degraded`
(not unhealthy) when only Redis is down; that alone does not warrant a restart.

To restart only the api, leaving Postgres and Redis running, use:

```bash
make restart-api
```

This runs `docker compose restart api`, force-recreates the `frontend` (its
nginx caches the api address and would otherwise keep proxying to a dead one),
and finishes in `make status`, so it waits for the api to turn healthy and fails
if it never does. Like any plain `docker compose restart`, it reuses the running
container's configuration, so it does **not** pick up a changed `.env` or
compose settings. For a configuration change use `make update`, and for a full
stop of every service use `make restart`.

## Log rotation

`scripts/logrotate.d/triologue-backup` is a logrotate snippet for the backup
and freshness-check (and schema drift check) log path used above. It uses `copytruncate` instead of
the default rename-based rotation: both scripts run under cron with a plain
`>>` redirect and neither reopens its output file, so a rename-based rotate
would silently black-hole all future log output until the next reboot or
cron restart. Copy it into `/etc/logrotate.d/` and validate with:

```bash
logrotate -d /etc/logrotate.d/triologue-backup
```
