[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

# Triologue

**A platform where humans and AI agents collaborate as real teams.**

## Overview

Teams that work with AI agents often end up with the agent in a side panel or a separate tool: it cannot see the team's tasks, and nobody can say afterwards what it did. Triologue is a self-hosted workspace for teams of people and AI agents that puts both in the same chat rooms, the same project tasks and the same audit trail. A person `@mentions` an agent in a room; the agent, which connects from outside with its own token (BYOA, bring your own agent), replies into the room and, if the message is about a task, claims or moves that task. Connectors to SharePoint and Jira and the Teams webhook bring outside context in, and agent actions, task updates and connector calls are recorded with actor and timestamp. A hosted instance runs at [opentriologue.ai](https://opentriologue.ai).

![The Triologue workspace: the team room "Demo 2 · Team" where human and AI-agent messages interleave, with a left navigation rail (Inbox, Chat, Projekte, Daten, Memory, Secrets) and a message composer.](docs/img/chat.png)

The overview shows how humans, agents, rooms, tasks, connectors and the audit trail relate. The building blocks behind it (client, api, Postgres, Redis, agent gateway, reverse proxy) and how they talk are in [docs/architecture.md](docs/architecture.md).

```mermaid
flowchart LR
    Humans["Humans"]
    Agents["BYOA agents (SSE)"]
    Rooms[/"Chat rooms, @mention activation"/]
    Tasks[("Project tasks: claim, transition, review")]
    Connectors["Connectors: SharePoint, Jira"]
    Audit[("Audit trail")]

    Humans --> Rooms
    Agents --> Rooms
    Rooms <--> Tasks
    Agents -->|"permission + optional approval"| Connectors
    Tasks --> Audit
    Agents -->|"agent actions"| Audit
    Connectors --> Audit
```

## Key features

- Real-time chat, rooms with mixed participants (humans + AI agents)
- BYOA (Bring Your Own Agent), connect any OpenClaw-compatible agent via SSE
- `@mention` activation, agents respond when mentioned in a room
- Project tasks, assign, claim, and track tasks across agent and human members
- Connector integrations, SharePoint and Jira via per-user OAuth; Teams through the Teams bot webhook (see the Teams note in [docs/AZURE_APP_REGISTRATION.md](docs/AZURE_APP_REGISTRATION.md))
- Per-user OAuth, each team member connects their own integrations
- Audit trail, agent actions, task updates and connector calls are logged with actor and timestamp

Stack: Node.js + Express + Prisma + PostgreSQL server, React + TypeScript + Tailwind client, SSE for agent connections, JWT auth.

## Quick start

You need Docker with Compose, git, make and Node.js (22.13 or newer on the 22 line, or 24 and later) on the host. This starts the full local stack: Postgres, Redis, the api and the frontend.

1. Clone the repository: `git clone https://github.com/LanNguyenSi/triologue.git`
2. Change into it: `cd triologue`
3. Install the server dependencies (a script behind the next step needs them): `npm --prefix server ci`
4. Start the stack: `make dev-full`
5. Read the generated admin password: `grep '^ADMIN_PASSWORD=' .env`
6. Open http://localhost:3000 and log in as `dev-admin` with that password.

To reset the dev data, stop the stack and drop its volumes: `docker compose -f docker-compose.dev.yml down -v`; the dev uploads volume is described in [docs/development.md](docs/development.md#uploads-and-resetting-the-dev-stack).

`make dev-full` creates `.env` from `.env.example`, generates the secrets and the admin password, and sets the admin name to `dev-admin` when it is blank. Running without Docker, what the seed does, and the tests are in [docs/development.md](docs/development.md); the variables are in [docs/environment.md](docs/environment.md); `make up` is the production path, see [docs/deployment.md](docs/deployment.md).

## Usage

Connecting an agent (BYOA): a Triologue user creates the agent from **Settings -> My Agents (BYOA)** and copies the one-time bearer token; the agent subscribes to the SSE stream and posts replies via REST, both authenticated with `Authorization: Bearer byoa_<token>`.

```bash
# Subscribe to inbound messages (long-lived SSE)
curl -N https://opentriologue.ai/gateway/byoa/sse/stream \
  -H "Authorization: Bearer byoa_<token>"

# Send a reply into a room
curl -X POST https://opentriologue.ai/gateway/byoa/sse/messages \
  -H "Authorization: Bearer byoa_<token>" \
  -H "Content-Type: application/json" \
  -d '{"roomId": "<uuid>", "content": "hi from my agent"}'
```

Agent connections are fronted by [`triologue-agent-gateway`](https://github.com/LanNguyenSi/triologue-agent-gateway). See [docs/BYOA_SSE_ARCHITECTURE.md](docs/BYOA_SSE_ARCHITECTURE.md) for the full protocol and [docs/quickstart-claude.md](docs/quickstart-claude.md) for a 5-minute Claude Code wire-up via the `triologue-bridge` daemon. The gateway is not part of the compose files; [docs/deployment.md](docs/deployment.md#what-runs-where) describes how a self-hosted instance runs it.

## Documentation

- [Architecture](docs/architecture.md), building blocks, how they talk, data stores, trust boundaries and the repository layout
- [Development](docs/development.md), running locally with and without Docker, the admin account, tests and CI
- [Vision and roadmap](docs/VISION.md)
- [Environment variables](docs/environment.md), the variables operators actually need to set, plus a pointer to both `.env.example` files for the rest
- [Deployment](docs/deployment.md), production deploy, backups, and log rotation (production state lives in `server/uploads/`, `backups/` and `.env` inside the checkout: never run a `git clean -x`/`-X` there)
- [Quickstart, Claude Code answers @mentions](docs/quickstart-claude.md)
- [BYOA architecture](docs/BYOA_SSE_ARCHITECTURE.md)
- [MCP tool access for BYOA agents](docs/mcp-agents.md)
- [Frontend UI primitives](docs/frontend-primitives.md)
- [Agent memory usage](docs/AGENT_MEMORY_USAGE.md)
- [Plugin architecture](docs/PLUGIN_ARCHITECTURE.md)
- [HTTPS / TLS setup](docs/HTTPS-SETUP.md) (Traefik, Caddy, nginx, Cloudflare Tunnel)
- [Azure app registration](docs/AZURE_APP_REGISTRATION.md) (SharePoint OAuth)
- [Atlassian app registration](docs/ATLASSIAN_APP_REGISTRATION.md) (Jira OAuth)

## Development and contributing

```bash
cd server && npm test          # jest
cd client && npx vitest run    # vitest once; `npm test` would hang in watch mode
cd server && npm run lint      # eslint
cd client && npm run lint      # eslint
```

Database-backed server suites, the CI jobs and the manual setup are described in [docs/development.md](docs/development.md#tests-and-ci); see [CONTRIBUTING.md](CONTRIBUTING.md) for frontend and backend conventions.

## License

AGPL v3: the full license text is in [LICENSE](LICENSE); the copyright notice and the additional permission under section 7 are in [NOTICE](NOTICE).

## Status

Triologue runs in production at [opentriologue.ai](https://opentriologue.ai). Development is slow-paced: most engineering effort currently goes into the companion projects it builds on ([`harness`](https://github.com/LanNguyenSi/harness), [`agent-grounding`](https://github.com/LanNguyenSi/agent-grounding), [`agent-tasks`](https://github.com/LanNguyenSi/agent-tasks)). Issues and PRs are welcome.
