# ============================================================================
# OpenTriologue — Makefile
#
# Usage:
#   make deploy      Production deploy (backup → build → update → status); keeps postgres/redis running
#   make update      Recreate changed services + frontend (no down), then wait for health
#   make restart     Full restart: down + up of ALL services incl. postgres/redis
#   make restart-api Restart only the api (postgres/redis keep running), then wait for health
#   make up          Start all services
#   make down        Stop all services (keeps data!)
#   make local-env   Create/fix local .env (incl. JWT_SECRET and ENCRYPTION_KEY)
#   make migrate     Run Prisma migrations in api container (stops on the first error; MIGRATE_RECOVERY=1 reruns the known-failed-migrations recovery)
#   make backup      dump + uploads archive → backups/
#   make restore     Restore a backup (newest, or FILE=...): api stopped, committed at the end
#   make logs        Tail all logs
#   make status      Wait for health and report (non-zero if not healthy); the dev stack when no production container exists
#   make dev         Local backend stack (api+db+redis) on the dev project
#   make dev-full    Full local stack incl. frontend :3000 on the dev project
#
# ⚠️  NEVER use `docker compose down -v` — it deletes the database!
# ============================================================================

SHELL := /bin/bash
COMPOSE := docker compose
BACKUP_DIR := ./backups
TIMESTAMP := $(shell date +%Y%m%d_%H%M%S)
ENV_FILE := .env
ENV_LOCAL_FALLBACK := .env.local
DEV_COMPOSE_FILE := docker-compose.dev.yml

# ── Production ──────────────────────────────────────────────────────────────

.PHONY: deploy
deploy: backup build update ## Production deploy: backup, build, recreate changed services only (postgres/redis keep running), wait for health
	@echo "✅ Deploy complete!"

.PHONY: up
up: ## Start all services
	$(COMPOSE) up -d
	@echo "⏳ Waiting for health checks..."
	@$(MAKE) status

.PHONY: local-env
local-env: ## Ensure local .env exists and has real JWT_SECRET and ENCRYPTION_KEY
	@if [ ! -f "$(ENV_FILE)" ]; then \
		if [ -f "$(ENV_LOCAL_FALLBACK)" ]; then \
			cp "$(ENV_LOCAL_FALLBACK)" "$(ENV_FILE)"; \
			echo "✅ Created $(ENV_FILE) from $(ENV_LOCAL_FALLBACK)"; \
		else \
			cp .env.example "$(ENV_FILE)"; \
			echo "✅ Created $(ENV_FILE) from .env.example"; \
		fi; \
	fi
	@# .env is read with dotenv, the parser the server itself uses, so every
	@# dotenv-accepted form counts as an assignment (VAR=value, indented,
	@# `export VAR=value`, `VAR = value`, `VAR: value`, quoted values, a
	@# trailing `# comment`) and the last assignment wins. A secret is
	@# regenerated when its effective value is missing, empty or
	@# whitespace-only, or still the placeholder that .env.example ships (the
	@# server refuses to start with any of these). Needs node and the server
	@# dependencies (npm --prefix server ci); .env is rewritten only through a
	@# temp file in the same directory plus a rename, so a failure leaves it
	@# untouched.
	@node server/scripts/local-env.js "$(ENV_FILE)" JWT_SECRET ENCRYPTION_KEY

.PHONY: migrate
migrate: ## Run Prisma migrations in api container (stops on the first error; rerun with MIGRATE_RECOVERY=1 to retry with the recovery)
	@set -e; \
	if $(COMPOSE) run --rm --no-deps --entrypoint "" api sh -lc "npx prisma migrate deploy"; then \
		echo "✅ Prisma migrations applied"; \
	elif [ "$(MIGRATE_RECOVERY)" = "1" ]; then \
		echo "⚠️  migrate deploy failed. Retrying with the recovery for the known failed migrations..."; \
		$(COMPOSE) run --rm --no-deps --entrypoint "" api sh -lc "npx prisma migrate resolve --rolled-back 20260221_agent_visibility" || true; \
		$(COMPOSE) run --rm --no-deps --entrypoint "" api sh -lc "npx prisma migrate resolve --rolled-back 20260221_byoa_unified_agents" || true; \
		$(COMPOSE) run --rm --no-deps --entrypoint "" api sh -lc "npx prisma migrate deploy"; \
		echo "✅ Prisma migrations applied (after recovery)"; \
	else \
		echo "⚠️  migrate deploy failed. To retry with the recovery for the known failed migrations, rerun with MIGRATE_RECOVERY=1"; \
		exit 1; \
	fi

.PHONY: down
down: ## Stop services (keeps data!)
	$(COMPOSE) down
	@echo "⚠️  Services stopped. Data intact."

.PHONY: build
build: ## Rebuild all images
	$(COMPOSE) build

.PHONY: update
update: ## Recreate changed services (no down) plus frontend (nginx caches the api address), then wait for health
	$(COMPOSE) up -d
	$(COMPOSE) up -d --force-recreate --no-deps frontend
	@echo "⏳ Waiting for containers to become healthy..."
	@$(MAKE) status

.PHONY: restart
restart: ## Full restart: down + up of ALL services incl. postgres/redis (outage; data kept)
	$(COMPOSE) down
	$(COMPOSE) up -d
	@echo "⏳ Waiting for containers to become healthy..."
	@$(MAKE) status

# Restart only the api (e.g. an api that hangs or turns unhealthy while Postgres
# and Redis are fine): docker compose restart does NOT stop or recreate postgres
# or redis, and it does NOT re-read a changed .env or apply changed settings (use
# make update for that). The frontend is force-recreated because its nginx
# resolves the api address once at start, so after an api restart it would keep
# proxying to the old address (502); the step is the same one `update` uses. Ends
# in status, so it waits for health and fails when the api does not become
# healthy, exactly like the other targets. Docker never restarts an unhealthy
# container by itself; see docs/deployment.md "An unhealthy or hanging api".
.PHONY: restart-api
restart-api: ## Restart only the api (postgres/redis keep running), force-recreate the frontend, then wait for health
	$(COMPOSE) restart api
	$(COMPOSE) up -d --force-recreate --no-deps frontend
	@echo "⏳ Waiting for containers to become healthy..."
	@$(MAKE) status

# ── Database ────────────────────────────────────────────────────────────────

.PHONY: backup
backup: ## Dump + uploads archive → backups/YYYYMMDD_HHMMSS.* (validated + rotated, see scripts/backup.sh)
	@BACKUP_DIR="$(BACKUP_DIR)" ./scripts/backup.sh

.PHONY: restore
restore: ## Restore a backup (newest backups/*.sql, or FILE=<path>): api stopped, schema replaced, dump committed only at the end; honors COMPOSE=... (see scripts/restore.sh)
	@BACKUP_DIR="$(BACKUP_DIR)" FILE="$(FILE)" COMPOSE="$(COMPOSE)" ./scripts/restore.sh

.PHONY: backup-list
backup-list: ## List available backups (dumps and uploads archives)
	@ls -lh "$(BACKUP_DIR)"/*.sql "$(BACKUP_DIR)"/*.uploads.tar.gz 2>/dev/null | grep . || echo "No backups found"

.PHONY: backup-freshness
backup-freshness: ## Alarm if the newest backup is stale or empty (see scripts/check-backup-freshness.sh)
	@BACKUP_DIR="$(BACKUP_DIR)" ./scripts/check-backup-freshness.sh

# ── Monitoring ──────────────────────────────────────────────────────────────

# `make status` checks the production containers. When none of them exists but
# dev containers do (make dev / make dev-full), it checks the dev stack instead.
# STATUS_STACK=prod or dev picks one (any other value fails); DEV_FRONTEND (default: the dev frontend if
# its container exists) lets `make dev` leave a frontend it did not start out.
DEV_FRONTEND ?= auto

.PHONY: status
status: ## Wait for health and report (non-zero if not healthy); finds the dev stack when no production container exists
	@set -e; \
	found() { for c in "$$@"; do if docker inspect --type container "$$c" >/dev/null 2>&1; then return 0; fi; done; return 1; }; \
	stack="$(STATUS_STACK)"; \
	case "$$stack" in \
		""|prod|dev) ;; \
		*) echo "STATUS_STACK must be empty, prod or dev (got '$$stack')" >&2; exit 2 ;; \
	esac; \
	if [ -z "$$stack" ]; then \
		stack=prod; \
		if ! found triologue-api triologue-frontend triologue-postgres triologue-redis \
			&& found triologue-dev-api triologue-dev-frontend triologue-dev-postgres triologue-dev-redis; then \
			stack=dev; \
		fi; \
	fi; \
	if [ "$$stack" = "dev" ]; then \
		echo "Dev stack ($(DEV_COMPOSE_FILE))"; \
		$(COMPOSE) -f $(DEV_COMPOSE_FILE) ps; echo ""; \
		frontend="$(DEV_FRONTEND)"; \
		if [ "$$frontend" = "auto" ]; then \
			frontend=""; \
			if found triologue-dev-frontend; then frontend=triologue-dev-frontend; fi; \
		fi; \
		HEALTH_TIMEOUT="$(HEALTH_TIMEOUT)" HEALTH_INTERVAL="$(HEALTH_INTERVAL)" ./scripts/wait-healthy.sh triologue-dev-api triologue-dev-postgres triologue-dev-redis $$frontend; \
	else \
		$(COMPOSE) ps; echo ""; \
		HEALTH_TIMEOUT="$(HEALTH_TIMEOUT)" HEALTH_INTERVAL="$(HEALTH_INTERVAL)" ./scripts/wait-healthy.sh triologue-api triologue-frontend triologue-postgres triologue-redis; \
	fi
	@curl -sf http://localhost:4001/api/health > /dev/null && echo "ℹ️  API also answered /api/health on host :4001" || true

.PHONY: logs
logs: ## Tail all logs
	$(COMPOSE) logs -f --tail=50

.PHONY: logs-api
logs-api: ## Tail API logs
	$(COMPOSE) logs -f --tail=50 api

.PHONY: logs-frontend
logs-frontend: ## Tail frontend logs
	$(COMPOSE) logs -f --tail=50 frontend

.PHONY: docs
docs: docs-openapi docs-ui ## Fetch OpenAPI spec and print Swagger UI URL

.PHONY: docs-openapi
docs-openapi: ## Download local OpenAPI spec to /tmp/triologue-openapi.yaml
	@curl -sf http://localhost:4001/api/openapi.yaml > /tmp/triologue-openapi.yaml && \
		echo "✅ OpenAPI fetched: /tmp/triologue-openapi.yaml" && \
		echo "🔎 Source: http://localhost:4001/api/openapi.yaml" || \
		(echo "❌ API not reachable, or the API docs are off (404). Start the API (make dev/dev-full); where the docs are off, set API_DOCS_ENABLED=true in .env and recreate the api."; exit 1)

.PHONY: docs-ui
docs-ui: ## Show local Swagger UI endpoint
	@echo "📘 Swagger UI: http://localhost:4001/api/docs"
	@echo "📄 OpenAPI:    http://localhost:4001/api/openapi.yaml"
	@curl -sf -o /dev/null http://localhost:4001/api/docs || \
		echo "ℹ️  The page did not answer. Start the API, and if it answers 404 set API_DOCS_ENABLED=true in .env and recreate the api."

# ── Development ─────────────────────────────────────────────────────────────

.PHONY: dev
dev: ## Local backend stack (api+db+redis) on the dev project
	@$(MAKE) _dev MODE=api

.PHONY: dev-full
dev-full: ## Full local stack incl. frontend reverse proxy :3000 on the dev project
	@$(MAKE) _dev MODE=full

.PHONY: dev-env
dev-env: local-env ## Dev .env: also a real ADMIN_PASSWORD and an ADMIN_USERNAME (no recursive make in this recipe)
	@# The seed refuses the .env.example ADMIN_PASSWORD placeholder, which would
	@# restart-loop the api on a fresh .env: give the dev admin a real one. The
	@# value is only written to .env, never printed. `local-env` stays secrets-only.
	@# The seed also refuses a blank ADMIN_USERNAME: a missing or blank one gets
	@# dev-admin, a value the operator set is never overwritten.
	@node server/scripts/local-env.js "$(ENV_FILE)" ADMIN_PASSWORD ADMIN_USERNAME=dev-admin

# Fails when a dev container does not become healthy or the migration fails.
# Each step is a recipe line of its own: a line holding $(MAKE) runs even under
# `make -n`, so the compose call must not share it.
.PHONY: _dev
_dev: dev-env
	$(COMPOSE) -f $(DEV_COMPOSE_FILE) up -d --build $(if $(filter full,$(MODE)),,postgres redis api)
	@echo "⏳ Waiting for the dev containers to become healthy..."
	@$(MAKE) status STATUS_STACK=dev DEV_FRONTEND="$(if $(filter full,$(MODE)),triologue-dev-frontend)"
	@$(MAKE) migrate COMPOSE="$(COMPOSE) -f $(DEV_COMPOSE_FILE)"
	@echo "🔧 API: http://localhost:4001"
	@echo "$(if $(filter full,$(MODE)),🖥️  Frontend: http://localhost:3000,🖥️  Frontend lokal starten: cd client && npm run dev)"

# ── Cleanup ─────────────────────────────────────────────────────────────────

.PHONY: clean
clean: ## Remove old images (keeps data!)
	docker image prune -f
	@echo "✅ Old images removed. Data intact."

# DANGER ZONE — requires explicit confirmation
.PHONY: nuke
nuke: ## ⚠️  DELETE database and volumes (backup first); built images stay
	@echo "🚨 This will DELETE ALL DATA including the database!"
	@read -p "Type 'DELETE EVERYTHING' to confirm: " confirm; \
	if [ "$$confirm" = "DELETE EVERYTHING" ]; then \
		$(MAKE) backup && $(COMPOSE) down -v && echo "💀 Everything deleted. Backup saved."; \
	else \
		echo "Cancelled."; \
	fi

# ── Help ────────────────────────────────────────────────────────────────────

.PHONY: help
help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-15s\033[0m %s\n", $$1, $$2}'

.DEFAULT_GOAL := help
