# Development

How to run Triologue on your own machine, how the first admin account comes
about, and how to run the tests. The README has the shortest path; this page
has the details behind each step. For production see
[deployment](deployment.md), for the building blocks see
[architecture](architecture.md).

## Prerequisites

- Docker and Docker Compose for the dev stack.
- Node.js 22.13 or newer on the 22 line, or 24 and later. CI runs both; the
  client image builds on 24 and the server image runs 22. Node 20 is end of
  life and no longer tested. The host needs node for `make local-env`, which
  runs a script, and for the manual path.
- For the manual path without Docker: a running PostgreSQL and Redis.

## The Docker dev stack

```bash
npm --prefix server ci   # `make dev-full` runs a script that needs the server dependencies
make dev-full            # full local stack: postgres + redis + api + frontend on :3000
```

`make dev-full` runs `make local-env`, which copies `.env.local` (if present)
or `.env.example` to `.env` if one does not exist yet, then generates a random
`JWT_SECRET` and `ENCRYPTION_KEY` for every one of them that is missing, empty,
whitespace-only, or still the placeholder from `.env.example`. The server
refuses to start with a placeholder or a value shorter than 32 characters in
either secret, so a hand-made `.env` needs real values too (for example
`openssl rand -hex 32`). `make local-env` runs `server/scripts/local-env.js`,
so it needs node on the host and the server dependencies installed.

`make dev` and `make dev-full` also set up the admin login in `.env`: a
missing or blank `ADMIN_USERNAME` becomes `dev-admin` (a value you set is never
changed), and a missing, blank or placeholder `ADMIN_PASSWORD` is replaced with
a random one. The password is only in `.env`.

`make dev-full` then builds and starts the stack with `docker-compose.dev.yml`;
the API comes up on `:4001` and the frontend on `:3000`. That dev file is its
own compose project (`name: triologue-dev`, with its own containers and named
volumes), but its `./backups` bind mount and host port `127.0.0.1:4001` are the
ones production uses, so running both on one host from the same checkout
collides on the port.

`make dev` starts just the backend (postgres + redis + api) on the same dev
project, leaving you to run the frontend yourself: install its dependencies
first (`npm --prefix client ci`), then `npm --prefix client run dev`.

`make up` is the separate production path (`docker-compose.yml`, project
`triologue`), which expects a pre-existing external Docker network named
`traefik` for TLS termination, see [deployment](deployment.md).

## The admin account

Every start of the `api` container runs the seed, which creates an admin user
from `ADMIN_USERNAME` and `ADMIN_PASSWORD` in `.env` and never changes the
password of an existing user (see [First start](deployment.md#first-start)).
The seed refuses an unset or blank `ADMIN_USERNAME`, and an unset or example
`ADMIN_PASSWORD` or one shorter than 12 characters; the api container then
restart-loops until it is fixed. `make dev` and `make dev-full` set both for
you, as above. Log in at http://localhost:3000 with them.

## Uploads and resetting the dev stack

The api container runs as uid 1000 and refuses to start when `/app/uploads` is
not writable by it. The dev stack therefore keeps uploads in the named volume
`triologue-dev_uploads_data` (initialised from the image, owned by uid 1000),
not in a host directory, so it needs no `chown` or `chmod` on any host, macOS
(colima, Docker Desktop) or Linux. Dev uploads do not touch `server/uploads`.
Production still uses the `server/uploads` bind mount, see
[deployment](deployment.md).

To reset the dev uploads, stop the stack and drop that volume:

```bash
docker compose -f docker-compose.dev.yml down && docker volume rm triologue-dev_uploads_data
```

`docker compose -f docker-compose.dev.yml down -v` resets the dev database and
Redis data together with it.

## Running without Docker

You need Node.js (see above), a running PostgreSQL and Redis.

```bash
# Server
cd server && npm install
cp .env.example .env   # fill in DB + secrets; set PORT=4001 for the client dev proxy
npm run db:migrate
npm run db:seed        # creates the admin user (reads server/.env), see below
npm run dev

# Client (separate terminal)
cd client && npm install
npm run dev
```

The client dev server listens on http://localhost:4000 and proxies `/api` and
`/socket.io` to `localhost:4001` (`client/vite.config.ts`), so run the server
with `PORT=4001`. The manual path runs the seed only through `npm run
db:seed`; add `ADMIN_USERNAME` and `ADMIN_PASSWORD` to `server/.env` before
running it, since `server/.env.example` does not list them. `ADMIN_USERNAME` is
required (no built-in name, the seed refuses to run without it), and the seed
refuses to create the admin without a strong `ADMIN_PASSWORD`.

Required variables in either `.env`: `DATABASE_URL`, `JWT_SECRET`,
`ENCRYPTION_KEY`. See [environment variables](environment.md) for the
variables operators actually need to set, and the `.env.example` files
themselves for the rest.

## Tests and CI

```bash
cd server && npm test          # jest
cd client && npm test          # vitest
cd server && npm run lint      # eslint
cd client && npm run lint      # eslint
```

Server suites that need a database are skipped unless `RUN_DB_TESTS=1` is set
and `DATABASE_URL` points at a migrated test database:
`cd server && npx prisma migrate deploy && RUN_DB_TESTS=1 npm test -- --runInBand`.
`npm test` in `client/` starts vitest in watch mode; use `npx vitest run` for
a single run.

`.github/workflows/ci.yml` runs on every push and pull request to
`master`/`main`: secret scan (gitleaks), shellcheck and tests for the ops
scripts, a check that the migrations match `schema.prisma`, typecheck, lint,
the client vitest suite, the server jest suite against a Postgres-backed test
database, and a build of both packages. The separate `Audit` workflow gates
dependency advisories, and the warn-only `OKF staleness` workflow reports
stale docs in the knowledge bundle under `docs/okf/`. See
[CONTRIBUTING.md](../CONTRIBUTING.md) for frontend and backend conventions.
