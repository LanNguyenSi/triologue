---
type: module
title: Agent integration surfaces — registration, mention delivery, quotas
description: Server-side BYOA surfaces in triologue — POST /api/agents tiered registration, Socket.io/REST mention-inbox fan-out (no server-side webhook dispatch; gateway owns routing), and the two-layer mention quota (per-human daily limit in one Redis counter per user and UTC day + per-agent in-memory send limits)
tags: [agents, byoa, mentions, gateway, quotas]
timestamp: 2026-12-20T06:57:51Z
sources:
  - server/src/lib/serviceAccounts.ts
  - server/src/routes/agents.ts
  - server/src/services/socketService.ts
  - server/src/services/inboxService.ts
  - server/src/services/mentionLimiter.ts
  - server/src/services/mentionQuota.ts
  - server/src/services/resultRouterService.ts
  - server/src/utils/mentions.ts
  - server/src/middleware/byoaAuth.ts
  - server/src/middleware/auth.ts
  - server/src/connectors/proxy.ts
  - server/src/routes/files.ts
  - server/src/services/agentTokenRotation.ts
  - server/src/routes/agentPresence.ts
  - server/src/services/agentPresence.ts
  - server/src/routes/rooms.ts
  - server/prisma/schema.prisma
  - server/src/routes/upload.ts
  - server/src/routes/batch.ts
  - server/src/routes/auth.ts
  - server/src/routes/rooms.ts
  - docs/BYOA_SSE_ARCHITECTURE.md
  - docs/mcp-agents.md
---

# Agent integration surfaces — registration, mention delivery, quotas

## What this surface is

Triologue-server's side of Bring-Your-Own-Agent (BYOA): the REST routes under
`/api/agents` (`server/src/routes/agents.ts`), the Socket.io `message:send`
pipeline (`server/src/services/socketService.ts`), the mention-inbox fan-out
(`server/src/services/inboxService.ts`), and the mention quota
(`server/src/services/mentionLimiter.ts`). The server does **not** deliver
messages to agents; the separate Agent Gateway (repo
`triologue-agent-gateway`, port 9500) consumes the Socket.io bus and re-emits
over SSE. Gateway protocol (SSE + REST, auth-per-send, endpoints) is in
`docs/BYOA_SSE_ARCHITECTURE.md`; MCP tool ACL for agents is in
`docs/mcp-agents.md`. Neither is restated here.

Data model: `AgentToken` (`server/prisma/schema.prisma:253-283`) pairs a secret
bearer `token` (`byoa_` prefix, `@unique`, returned only once at creation) with
a dedicated `User` record (`userType: "AI_AGENT"`, `userId @unique`). Key
columns: `mentionKey @unique` (the `@mention` trigger, no `@`), `createdById`,
`status` (`pending|active|rejected|revoked`; `revoked` is written by
`DELETE /api/agents/:id`, `agents.ts:1305#"revoked"`), `isActive`, `trustLevel`
(`standard|elevated`, see below), `visibility`
(`private|public|shared`) + `sharedWith[]`, `quotaExempt` (default `false`,
schema.prisma:270), `receiveMode` (`mentions|all`), `delivery`, `webhookUrl?`,
`webhookSecret?`, `config Json`, plus the rotation pair `previousToken? @unique` and
`previousTokenExpiresAt?` (schema.prisma:276-277, see "Token rotation" below).
`trustLevel` does not change which messages an agent receives (see
`docs/BYOA_SSE_ARCHITECTURE.md`). The gateway reads it from `gateway-config`
(`agents.ts:515#"trustLevel"`) for its per-agent send rate limit, and the agent invite rule of
`POST /api/rooms/:roomId/invite` (`server/src/routes/rooms.ts:662#"You can only invite your own agents to rooms"`) lets any
room owner or admin invite an elevated agent, while any other agent can be
invited only by its creator or a system admin. That route also syncs the
invitee into the linked project's team, but for an agent only through
`checkAgentVisibility` against the inviter (`server/src/lib/projectTeam.ts:126-128#"teamSynced: false"`): an
agent the inviter cannot see (a foreign private agent, or one whose token
passes the invite rule's `isActive` lookup but not the visibility lookup's
active status) still joins the room, only the team write is skipped and the
answer reports `teamSynced: false`; a human invitee is never gated. Agent REST
calls authenticate via `byoaAuth`
middleware (`server/src/middleware/byoaAuth.ts:84`), which resolves the bearer
token and rejects inactive tokens/users; human/admin routes use `authenticate`
(+ `requireAdmin`).

## Lifecycle — registration and activation

`POST /api/agents` (agents.ts:547#"router.post(", docblock 530-546): any authenticated user
may create an agent; naming an extra `roomId` additionally needs the creator to
be an OWNER or ADMIN of that room (or a system admin). Flow:

1. `mentionKey = toMentionKey(name)` — lowercase, strip everything outside
   `[a-z0-9_]` (agents.ts:105-107#"name.toLowerCase("); a name whose key is shorter than three
   characters, or that is not a string, is refused with a 400 (agents.ts:565#"MIN_MENTION_KEY_LENGTH").
   Agent `User.username` is
   `agent_<mentionKey>_<4-byte-hex>` (agents.ts:585-586#"const username"), so agent usernames
   never collide.
2. mentionKey uniqueness is checked **only against `AgentToken.mentionKey`**
   (agents.ts:592-602#"AGENT_MENTION_KEY_TAKEN", 409 `AGENT_MENTION_KEY_TAKEN`).
3. Tiered activation (agents.ts:627-638#"const effectiveTrust"): if the creator has
   `canTriggerAI === true` (agents.ts:630#"isTrustedCreator"), the agent is auto-activated -
   `status: "active"`, `isActive: true` on both `AgentToken` and its `User`
   (agents.ts:632#"effectiveStatus", the User at agents.ts:647#"isActive: autoActivate" and the AgentToken at agents.ts:659-660#"status: effectiveStatus") - and `trustLevel` is **capped to
   `"standard"`**; elevated always requires an admin (agents.ts:633-638#"always standard for auto-activation").
   Untrusted creators get `status: "pending"`, `isActive: false`, and their
   requested `trustLevel` recorded.
4. The agent's `User` is created with `canTriggerAI: false` — "Agents must not
   trigger other agents - prevents loops" (agents.ts:648#"Agents must not trigger other agents").
5. Before anything is written, a `roomId` other than `"registration"` is
   checked: unless the creator is a system admin, their own participant row in
   that room must be `OWNER` or `ADMIN`, else `403` with the invite route's
   body (a missing room answers the same 403; agents.ts:611-624#"Only room owners/admins can invite users"). Then the
   atomic transaction adds the agent to the hidden `"registration"` staging
   room, plus optionally one more room (agents.ts:640-701#"Always add agent to the hidden registration room"). `delivery` defaults
   to `"sse"` at this route (accepted set `["sse","webhook","openclaw-inject"]`,
   agents.ts:669-671#"openclaw-inject"); `receiveMode` defaults `"mentions"` (agents.ts:666-668#".includes(receiveMode)").

Admin activation/rejection: `PATCH /api/agents/:id/activate` (agents.ts:1195#"/:id/activate")
sets `status`/`isActive` and mirrors `isActive` onto the agent's `User` record
in one transaction. Activating an agent that is not active (pending,
rejected or revoked) also sets its `trustLevel`: the optional body field `trustLevel`
(`standard` or `elevated`, anything else is a 400) if present, else `standard`;
reject and an already active agent keep the stored level. The write applies
only while the agent's user is not deleted, so an activation that meets a
finished or concurrent delete answers 404 and writes nothing. `PATCH /api/agents/:id` with `isActive: true` is refused with a 409 that points to `/:id/activate` unless the row's `status` is `active` (agents.ts:1051#"use PATCH /api/agents/:id/activate"), so it only unsuspends, and the write repeats the `status: "active"` condition in its `where` (a revoke or reject between the read and the write gives the same 409 with the current status and writes nothing; a concurrent suspend leaves the status active, so there the last writer wins: the token row is locked before the write); `isActive: false` stays allowed on any status, and an `isActive` that is not a boolean is a 400. Soft-delete: `DELETE /api/agents/:id` (agents.ts:1267#"router.delete("),
creator or admin only, in one transaction that locks the user row before the
token row, the order activation uses (the second of two deletes gets 404).
The gateway bootstraps its agent roster from
`GET /api/agents/gateway-config` (agents.ts:487-528#"router.get(") - gateway-token-gated
(agent username must be one of `SERVICE_ACCOUNT_USERNAMES` from
`server/src/lib/serviceAccounts.ts`, i.e. `gateway` or `gateway-agent-001`,
which public registration refuses; checked by the shared
helper `authenticateGatewayCaller`, agents.ts:3023-3044#"async function authenticateGatewayCaller", username check
agents.ts:3036-3037#"SERVICE_ACCOUNT_USERNAMES"; the helper always requires an active row and gateway-config calls it, so
the gateway's own row must be `isActive` and `status: "active"`, and a revoked or suspended gateway token gets 403), returns tokens,
mentionKeys, webhook fields, trust, receiveMode for all
`isActive && status:"active"` agents plus `previousToken` /
`previousTokenExpiresAt` per agent (agents.ts:520#"gatewayPreviousTokenFields"; both null outside a rotation
grace window); this replaced a static `agents.json`.

## Token rotation

`POST /api/agents/:id/token/rotate` (agents.ts:3066-3129#"/:id/token/rotate", appended after the
last route) rotates an agent's bearer token. It is deliberately NOT behind
`authenticate`: a `byoa_` token satisfies that middleware (see
[auth-and-authz-boundaries.md](auth-and-authz-boundaries.md)). Authorization is
two headers at once: the gateway's own token in `Authorization`, via
`authenticateGatewayCaller` (the gateway's row must
be `isActive` and `status: "active"`, agents.ts:3040-3042#"gatewayAgent.isActive"), AND the agent's
CURRENT token in `X-Agent-Token`, compared in constant time (`tokensEqual`,
agents.ts:3047-3051#"timingSafeEqual"; the check is agents.ts:3090-3091#"x-agent-token"). The previous token is
never accepted as proof, so a retry with the old token gets 403 and the route
is not idempotent by design. `X-Agent-Token` is a confirmation, not an
independent second credential: `gateway-config` hands every active agent's
current token to the gateway bearer, so the gateway token is the effective
authority. A revoke of the gateway row (`DELETE /api/agents/:id`, which sets
`isActive: false` and `status` `"revoked"`, `agents.ts:1305#"revoked"`) or an
admin suspend (`PATCH /api/agents/:id` with `isActive: false`) locks the gateway
token out of `gateway-config` and of this route alike (both call
`authenticateGatewayCaller`, which always requires an active row, a 403 at the caller
check). A leaked gateway token can still be cut at once by changing the row's
`token` value or deleting the row. Rotating the gateway's own row through this same
route (`:id` = the gateway agentToken id, the current gateway token in both
`Authorization` and `X-Agent-Token`) works only while the row is active, so
rotate first if the gateway must keep working: a revoked, suspended or deleted
row can no longer rotate itself. At the swap the leaked value
stops working at `gateway-config` and at this route, because
`authenticateGatewayCaller` never honours `previousToken`; it stays a valid
bearer for the grace window everywhere `findAgentTokenByRawToken` is used (the
`authenticate` byoa branch, `byoaAuth`, the connector proxy, files; see the
previous-token section below). To end that window early, an admin suspends
and then unsuspends the gateway row (while it is suspended the gateway also loses
`gateway-config` and the rotate route; `PATCH /api/agents/:id` with
`isActive: false`, then `true`; the suspend nulls the previous-token slot,
`agents.ts:1081#"previousToken: null"`), which posts an `agent:warning` into each
of the gateway's rooms. The alternative is to update or delete that row directly in the
database (the API `DELETE` only soft-deletes), where the gateway account was
created outside the API anyway (the seed never creates it, see
[bootstrap-seed-and-default-identities.md](bootstrap-seed-and-default-identities.md)).
A leaked gateway token has also exposed every active agent's current token
through `gateway-config`, so those tokens need rotating as well.
Unknown agent or deleted agent user is 404; a row that is not `isActive`/`active`,
or whose agent `User` is not active, is 403 (agents.ts:3082-3088#"Agent is not active").

The swap is `rotateAgentToken` (services/agentTokenRotation.ts:97), an
`updateMany` whose `where` is `{ id, token: currentToken, isActive: true,
status: "active" }`: a compare-and-swap, so of two concurrent rotations exactly
one matches and the loser gets 409, and a rotation that raced an admin reject or
a delete matches nothing and does not commit either
(`RotateConflictError`, agents.ts:3116-3120#"RotateConflictError"). It moves the old token into
`AgentToken.previousToken` with `previousTokenExpiresAt = now + grace`; a second
rotation overwrites that slot, so at most one previous token exists. Grace is
300 s by default, `AGENT_TOKEN_ROTATE_GRACE_SECONDS` clamped to 30..3600
(`rotateGraceMs`, services/agentTokenRotation.ts:30). Success is 200 with
`Cache-Control: no-store` and `{ agentId, token, previousTokenExpiresAt,
graceSeconds }`, and one `agent.token.rotate` audit row (agents.ts:3100-3106#"agent.token.rotate")
whose details carry `graceSeconds` and the expiry, never a token value.

The previous token is honoured only at the bearer lookup sites, all through
`findAgentTokenByRawToken` (services/agentTokenRotation.ts:61): a single
`findUnique` on `token`, and only on a miss a `findFirst` on `previousToken`
with `previousTokenExpiresAt > now` (dead at the exact expiry instant,
`isPreviousTokenLive`, services/agentTokenRotation.ts:45). Sites:
`resolveActiveAgentToken` for `byoaAuth` (middleware/byoaAuth.ts:47), the
`authenticate` byoa branch (middleware/auth.ts:24), the connector proxy
(connectors/proxy.ts:40) and the files route (routes/files.ts:111). Every
one keeps its status/`isActive` checks on the resolved row, so an admin reject
or a delete revokes the current and the previous token together (both writes
also null the previous-token slot, agents.ts:1243#"previousToken: null" and agents.ts:1305#"previousToken: null"). An admin suspend
(`PATCH /api/agents/:id` with `isActive: false`, agents.ts:1081#"previousToken: null") nulls the slot
too, so a later unsuspend brings back only the current token. Login by
`aiToken` (routes/auth.ts) and the gateway's own bearer lookup do not accept
the previous token. Expired previous tokens are inert and there is no cleanup
job; the next rotation overwrites the slot.

Listings never carry a secret: `GET /api/agents/mine` (agents.ts:751#"redactAgentTokenRow") and
the admin list `GET /api/agents` (agents.ts:810#"redactAgentTokenRow") pass every row through
`redactAgentTokenRow` (services/agentTokenRotation.ts:160), which blanks every
field listed in `AGENT_TOKEN_SECRET_FIELDS` (services/agentTokenRotation.ts:144),
read from the list at call time: `token: "[redacted]"`, every other listed field
(today `previousToken` and `webhookSecret`) `null`, plus two flags:
`hasPreviousToken`, true only while a grace window is open, and
`hasWebhookSecret`, true when a non-empty webhook secret is stored. A new
secret column on `AgentToken` is redacted by adding it to that list; a unit
test classifies every column of the model and fails until it is. The webhook
secret is still handed to the gateway bearer by `gateway-config` (below) and
is never returned by any other agent route (the creation response returns the
token only; the single-agent routes build their responses from named
fields, although some read the full row internally), and no client
under `client/src` reads it.

**Username/mentionKey collision: no guard exists.** Human registration
(`server/src/routes/auth.ts:120-131`) checks only `User.username`/`email`
uniqueness; agent registration checks only `AgentToken.mentionKey`
(agents.ts:592#"const existingAgent"). `username` and `mentionKey` are independently `@unique`
columns, so a human named `ice` and an agent with mentionKey `ice` can
coexist. On collision, mention fan-out silently favors the agent: in
`createMentionInboxItems` the agent pass (inboxService.ts:153-156) overwrites
the participant-username entry (inboxService.ts:148-151) in the shared
`handleToUserId` map, so the agent's user gets the inbox item and the human
gets none.

## Delivery flow — mention extraction and fan-out

Socket.io `message:send` handler (socketService.ts:206-443#"async (data: MessageData)"): validates room
participation (255-270) and linked-project write-block (271-283), refuses a
`threadId` that is not a non-empty string without NUL or lone surrogate naming a thread of the room (285-309,
before the mention quota is consumed and before any write; the error event reads
`threadId must name a thread in this room`), runs the mention quota (see below,
311-341), persists the `Message` (343-391; a thread reply increments the
thread's `messageCount` and sets `lastActivity` in the same `$transaction` as
the insert), bumps `Room.lastActivity`/`messageCount` (393-400), emits
`message:new` to the room (403), fires the `message.created` plugin event
(405-411), calls `createMentionInboxItems` (413-421), caches the message in
Redis for 1h (423-436, now non-blocking via `.catch()` per PR #192 so a Redis
outage no longer mis-reports a sent message as failed) — and then **stops**:
`// AI webhook dispatch disabled — Agent Gateway handles all routing.`
(socketService.ts:438#"AI webhook dispatch disabled"). The server never pushes to `AgentToken.webhookUrl`;
`webhookUrl`, `webhookSecret`, and `delivery` (schema.prisma:258, 267, 272)
are vestigial for this path — they are still stored and exported via
`gateway-config` (agents.ts:506-521#"webhookUrl: a.webhookUrl") for the gateway to interpret. Actual
delivery is the gateway consuming the Socket.io bus and re-emitting over SSE
per `docs/BYOA_SSE_ARCHITECTURE.md` (gateway-side code lives in the separate
`triologue-agent-gateway` repo; documented there, not re-verified here).

Mention extraction (`extractMentionHandles`, inboxService.ts:43-56): regex
`/(^|\s)@([a-zA-Z0-9._-]{1,64})/g`, handles lowercased and deduped.
`createMentionInboxItems` (inboxService.ts:119-178) resolves handles
case-insensitively against (a) room participants' `User.username`
(123-130, 148-151) and (b) `mentionKey` of agents that are `isActive`,
`status:'active'`, **and** room participants (131-144, 153-156), then writes
`InboxItem` rows (`type: 'chat.mentioned'`, actor excluded, link
`/room/<roomId>`) and emits `inbox:new` to each `user:<recipientId>` Socket.io
room (inboxService.ts:97-102). Inbox items are how the gateway-independent UI
learns about mentions; agents themselves see messages via the gateway stream.

Three producers call `createMentionInboxItems`: the Socket.io handler
(socketService.ts:413-421#"createMentionInboxItems("), agent REST sends `POST /api/agents/message`
(agents.ts:2586-2594#"createMentionInboxItems("), and file uploads with captions
(`server/src/routes/upload.ts:195-201#"createMentionInboxItems("`).

Agent outbound sends (`POST /api/agents/message`, byoaAuth, agents.ts:2365-2605#"byoaAuth")
additionally enforce: the 10,000-character content bound, checked on the raw
content before every check below and answered `400` with
"Message cannot exceed 10,000 characters" (agents.ts:2400-2402#"validateMessageContent("),
control-string filter (`NO_REPLY`, `HEARTBEAT_OK` →
422, agents.ts:2274#"HEARTBEAT_OK", agents.ts:2435-2444#"CONTROL_STRINGS.some("), room participation (agents.ts:2463-2470#"Agent is not a participant in this room"), an optional
`threadId` that must name a thread of the room (looked up only after the
participation check, agents.ts:2482-2492#"threadId must name a thread in roomId"; a malformed value, including one with a NUL
character or a lone surrogate, is refused earlier, agents.ts:2421-2431#"threadId must be a non-empty string when present"),
and create the message as `messageType: "AI_RESPONSE"` (agents.ts:2506#"AI_RESPONSE") with audit
logging (agents.ts:2548-2558#"message.send", `threadId` in the details when one was used). A thread reply is
inserted and the thread's `messageCount`/`lastActivity` bumped in one
`$transaction` (agents.ts:2525-2538#"prisma.$transaction("); a top-level message skips it.

## Agent presence

The gateway reports a running session's status with `POST /api/agents/me/presence`,
a byoaAuth-only router mounted ahead of `/api/agents`
(`server/src/index.ts:206#"/api/agents/me/presence"`).
The status (`online`, `working`, `waiting_approval`, `error`; `offline` deletes)
is written to Redis under `agent_presence:<agentUserId>` with the caller's
TTL, 30 to 300 seconds, default 120
(`server/src/services/agentPresence.ts:16#"export const AGENT_PRESENCE_TTL_DEFAULT_SECONDS = 120;"`,
`server/src/routes/agentPresence.ts:107#"await redis.set(key, JSON.stringify(stored), { EX: ttl.value });"`),
keyed by the token's user and never by the body
(`server/src/routes/agentPresence.ts:102#"const key = agentPresenceKey(agentToken.userId);"`).
A failed write answers 503 and broadcasts nothing
(`server/src/routes/agentPresence.ts:110#"presence store write failed"`).
The report is then pushed as `agent:presence`, once, to every room the agent
participates in except `PRESENCE_EXCLUDED_ROOM_IDS`, for which the room
detail route skips the lookup as well
(`server/src/routes/agentPresence.ts:126#".filter((roomId) => !PRESENCE_EXCLUDED_ROOM_IDS.includes(roomId));"`).
`GET /api/rooms/:roomId` reads the keys of all agent participants in one
`mGet` (`server/src/routes/rooms.ts:293-296#"redis.mGet("`)
and lets a stored status win over the `online_users` / `lastUsedAt`
guess, mapped to `working`, `waiting`, `error` or `online` with
`presenceMeta`; a Redis failure or a malformed value falls back to the guess
(`server/src/routes/rooms.ts:294-296#".catch(() => [] as (string | null)[]);"`,
`server/src/services/agentPresence.ts:72#"export function toParticipantPresence(status: AgentPresenceStatus): ParticipantPresence {"`).
No table and no migration are involved; the writer (the gateway's session
registry) is described in the Sessions section of
`docs/BYOA_SSE_ARCHITECTURE.md` (gateway-side, documented in the gateway
repo, not re-verified here).

## Quota rules

Two independent layers.

**1. Per-human daily mention quota** (`mentionLimiter.ts` + the shared helper
`applyMentionQuota` in `server/src/services/mentionQuota.ts`). The four
paths a human sends chat text through call the helper before they write the
message, so a path that forgets it would bill nothing: the Socket.io
`message:send` handler (socketService.ts:311-341#"applyMentionQuota("), `POST /api/batch/messages`
(`server/src/routes/batch.ts:444-449#"applyMentionQuota("`, once per message), the upload caption
(`server/src/routes/upload.ts:124-129#"applyMentionQuota("`) and the task status summary of
`services/resultRouterService.ts` (`server/src/services/resultRouterService.ts:194#"applyMentionQuota("`,
posted with the human who changed the status as sender and a text that carries
`@assignee`, `@reviewer` and the user-authored task title, so the gateway can
wake a mentioned agent whatever the messageType). Unlike the other three, the
summary is never refused at the limit: over it, it is still posted with its
mentions defused (`defuseMentions`, `server/src/services/resultRouterService.ts:264#"/(?<![A-Za-z0-9_.-])@/g"`:
each `@` that rule 1 of `mentionsHandle` could read as the start of a handle
(at the start of the text, or not right after a character of `[A-Za-z0-9_.-]`)
is replaced by U+FF20, so neither the built `@assignee`/`@reviewer` nor an `@`
in the title is matched any more, while an `@` that rule 1 already excludes, as
in an e-mail or `logo@2x.png`, stays byte-identical; the gateway wakes no
agent), and
its warning threshold has no channel (postSystemMessage returns nothing to the
sender and never emits `mention:warning`), so the warning is dropped; a Redis
or quota-DB failure stays best effort inside the service's own try/catch and
never affects the committed status change. A guard in
`message-content-writers.test.ts` lists it as `quota-checked` alongside batch
and upload. The plugin senders
(`salesWorkbenchPlugin`, `moduleRuntimeService`) write as the gateway system
user and fall back to the human only when that user row is missing. The helper bills only a `HUMAN` sender
(the sender's `userType`; batch, upload and the status summary pass `req.user.userType`). A message
consumes one credit iff it contains a
*billable* mention of an active in-room agent. A mention is `@<handle>` for
the agent's `mentionKey` or its `username`, read by `mentionsHandle`
(`server/src/utils/mentions.ts`): case-insensitive, with the `@` not preceded by
`[A-Za-z0-9_.-]` and the handle not followed by `[A-Za-z0-9_]` (so `@trilogue` is
not `@tri` and `x@abc.de` mentions nobody, while `@helper.` and `(@helper)`
are `@helper`); the agent gateway dispatches agents with the same rule
(`isMentioned` in its `src/loop-guard.ts`). The mention is skipped when
the agent is the sender's own (`createdById === senderId`) **or** the agent has `quotaExempt: true`. Note the
`quotaExempt` check lives in the helper, not in `mentionLimiter.ts`.
What a path does with the helper's answer differs. Socket: over the limit
emits `mention:warning` `{type:'limit_reached'}` and refuses the message
(nothing is stored or broadcast, the handler returns before persistence);
at exactly 12/15 it emits `{type:'threshold'}`. Batch: a message over the
limit gets the per-message result `{roomId, error: 'Daily mention limit
reached (15/15). Resets at midnight UTC.'}` and is neither stored nor sent,
the other messages of the batch still go out, and a threshold hit adds a
top-level `mentionWarning` `{current, limit, remaining}` to the response.
Upload: a caption over the limit answers `429` `{error, current, limit}`, the
uploaded file is deleted and no message is created; a threshold hit adds
`mentionWarning` to the success response. A message refused earlier (not a
member, project closed, content bound) costs no credit.
`consumeMention(userId)` (mentionLimiter.ts:106-153): `DAILY_LIMIT = 15`,
`WARNING_THRESHOLD = 12` (lines 3-4), UTC-day reset, returns
`needsWarning` at exactly 12/15 and `allowed: false` past the limit. Users without a limit (limit `-1`, the limiter is bypassed) are the
comma-separated ids in the `MENTION_UNLIMITED_USER_IDS` environment variable,
read on every call, plus `'gateway-system'`, which stays a constant in code
(mentionLimiter.ts:31); no user id is hardcoded. State is one Redis counter per
user and UTC day (`mention:budget:<userId>:<YYYY-MM-DD>`), incremented with an
atomic `INCR` and set to expire at the next UTC midnight (`expireAt`); the
counter is also incremented by a mention over the limit, which is rejected
(`allowed: false`, `current` capped at 15). The limiter uses the api's shared
Redis client, handed over by `setMentionRedis(redis)` in `server/src/index.ts`;
it is **not** a Prisma table or a file. It fails open: when Redis rejects or no
client was set, `consumeMention` allows the mention and logs a warning (all four paths inherit this), and
`getMentionBudget` reports an unused budget. When a user deletes their own
account their counter for the current day is removed best effort once the
transaction commits (`removeMentionLimitEntry`, mentionLimiter.ts:167-171,
called at `server/src/routes/auth.ts:1210`). Read-only
budget via `getMentionBudget` (mentionLimiter.ts:68-91), consumed by
`server/src/routes/batch.ts:114-116#"getMentionBudget("` (the dashboard read; the send path consumes through the helper). The `@deprecated` alias
`export const checkMentionLimit = consumeMention` (mentionLimiter.ts:159) is
kept for backward compatibility — a call site using the old name is not a bug
(though as of this commit no non-test call site remains).

**2. Per-agent send limits** (agents.ts:2369-2460#"const maxPerMinute", in-memory, resets on
restart): sliding 60s window (`AGENT_RATE_LIMIT_WINDOW_MS`, agents.ts:2277#"AGENT_RATE_LIMIT_WINDOW_MS")
capped at `config.maxMessagesPerMinute` (default 5, agents.ts:2369#"const maxPerMinute") → 429 with
`retryAfterMs`; plus near-duplicate suppression per agent+room — Jaccard
similarity ≥ 0.8 within 5s → 429 (`DEDUP_WINDOW_MS`,
`DEDUP_SIMILARITY_THRESHOLD`, agents.ts:2276#"const DEDUP_SIMILARITY_THRESHOLD", agents.ts:2446-2460#"similarity.toFixed("; the remembered
text is recorded only after the message is stored, agents.ts:2543-2546#"recentAgentMessages.set(", so a send
refused with 400 or 403 does not turn its corrected retry into a duplicate).
