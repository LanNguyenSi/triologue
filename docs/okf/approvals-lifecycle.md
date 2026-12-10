---
type: invariant
title: Approvals lifecycle — creation, decision authority, and the (closed) list-scoping gap
description: ApprovalRequest rows are created only by the connector proxy after task authorization, decided only by entitled humans (403 before 409); GET list/get is now membership-scoped (fixed, agent-tasks 946fa940, PR #180).
tags: [approvals, connectors, security, authz]
timestamp: 2026-12-06T12:03:59Z
sources:
  - server/src/routes/approvals.ts
  - server/src/connectors/proxy.ts
  - server/src/connectors/inputHash.ts
  - client/src/components/ApprovalBoundInput.tsx
  - client/src/pages/ApprovalsPage.tsx
  - server/prisma/schema.prisma
  - server/prisma/migrations/20260923094230_self_delete_restrict_fks_invite_and_approval/migration.sql
  - server/src/__tests__/approvals.test.ts
  - server/src/__tests__/connectorProxyApproval.test.ts
  - server/prisma/migrations/20261114120000_approval_request_input_hash/migration.sql
  - server/src/middleware/auth.ts
  - server/src/index.ts
  - server/src/routes/auth.ts
---

# Approvals lifecycle — creation, decision authority, and the (closed) list-scoping gap

## The invariant

An `ApprovalRequest` row is only ever **written** by one code path and only ever **decided** by an entitled human:

1. **Creation happens exclusively in the connector proxy.** `POST /api/connectors/:connectorId/actions/:actionId` (`server/src/connectors/proxy.ts:30`, mounted at `server/src/index.ts:211`) creates the row via `prisma.approvalRequest.create` (`proxy.ts:191-204`) and only when the connector action declares `action.requiresApproval === true` (`proxy.ts:130`). No other code creates approvals; the proxy never reads the list back (per the file-level doc in `approvals.ts:8-19`, `approvalRequest.findMany` has no callers outside `routes/approvals.ts`).

2. **A caller-supplied `taskId` is resolved and authorized BEFORE any trust is derived from it.** `proxy.ts:83-117`: the task is loaded, then access requires `task.assignedTo === agentToken.userId` (`proxy.ts:110`); a room membership alone is not enough, and a task nobody is assigned to gives no access either, so both answer 403 "Agent has no access to this task context" (`proxy.ts:111-113`). The restriction exists because the execution path resolves the OAuth token of the task's creator: any agent that could reach a task context would otherwise run with another person's connected account. Only the resulting `authorizedTask` feeds the approval's `taskId` and `projectId` (`proxy.ts:148,189`). Ordering matters because `ApprovalRequest.taskId` has **no Prisma `@relation`/FK** (`server/prisma/schema.prisma:760`; the model's only relation is `requester` on `requestedBy`, `schema.prisma:777`), so nothing downstream re-validates it -- an unauthorized taskId would steer both who may decide (via `projectId`) and where the room notification lands (`proxy.ts:76-82` comment).

3. **A prior approval is reusable for 24h, but only for the identical input.** Before creating a new row, the proxy hashes the input the action will run with and looks for an existing `status: "approved"` row matching `(requestedBy: agentToken.userId, connectorId, actionId, taskId, inputHash)` with `createdAt >= now - 24h` (`proxy.ts:124-182`; the hash is a condition of the `findFirst` query itself, not a filter on its result; the window keys on `createdAt`, not `decidedAt`, and `taskId` matches exactly, including `null` for task-less calls). The input is the request body minus `approvalReason` and `taskId` (`proxy.ts:124-127`), the same value that is later sent to the provider (`proxy.ts:316`), so an approval for one input never authorises another: an approval to delete item A does not let the caller delete item B, and an extra key, a changed value or the same content nested differently each find no approval and follow the new-request path below. `inputHash` is the SHA-256 (hex) of a canonical JSON form (`server/src/connectors/inputHash.ts`): object keys sorted recursively, keys with an `undefined` value dropped, array order kept, numbers and strings written as `JSON.stringify` writes them (`1` and `1.0` alike, a string never equal to a number), `null` distinct from an absent key, values that are not JSON (bigint, non-finite number, a cycle) refused. The reuse is not single-use: the same input may run as often as the caller likes until the window closes. A row whose `inputHash` is `null` never matches, because a `null` column cannot equal the hash of a request: the column (`schema.prisma:783`) was added nullable without a backfill, so every row that existed before it, approved or still pending, authorises nothing; a pending one that a human decides later keeps its `null` hash, and the agent's next call creates a fresh request that needs a new decision. If an approved row is found, the action proceeds without a new approval, logging `approval.reused` (`proxy.ts:293`; the event was called `approval.consumed` before, which suggested a single use that never existed; nothing in the repository reads it). If not, the new row is created `status: "pending"` with `actionInput: req.body`, the `inputHash`, `riskLevel: action.riskLevel ?? "medium"` (`proxy.ts:191-204`), the project room and inbox are notified (`proxy.ts:221-279`, non-fatal on failure), and the proxy returns **202** with `{ requiresApproval: true, approvalId }` (`proxy.ts:281-285`). When the parsed body has no canonical form (a JSON number literal like `1e400` that overflows to `Infinity` through `JSON.parse`, say), the hash step answers **400** with the fixed body `{"error":"Action input cannot be canonicalised"}`, which echoes nothing of the input, before any lookup or creation (`proxy.ts:159-170`); every other error in the handler, `TypeError` included, stays a 500. Ahead of the hash, the same gate refuses an `approvalReason` that is present and not a string, or longer than 1,000 characters (`MAX_APPROVAL_REASON_LENGTH`, `proxy.ts:18#"MAX_APPROVAL_REASON_LENGTH = 1000"`), with **400** `{"error":"approvalReason must be a string of at most 1,000 characters"}` (`proxy.ts:136-145#"approvalReason must be a string of at most"`): the reason is the only caller text that reaches the room message content and every member's inbox `message`, so an over-long or non-string one is refused before the lookup, the row, the message and the inbox items.

4. **Scope determines decision authority.** `projectId` is `authorizedTask?.projectId ?? undefined` (`proxy.ts:189`): task-scoped approvals are decidable by that project's owner/team; task-less approvals stay `projectId = null` and are **admin-only**.

5. **Decide is human-only AND entitlement-gated.** `PATCH /api/approvals/:id/decide` (`approvals.ts:154`, mounted at `index.ts:215`) requires `requireHuman` (`middleware/auth.ts:130-135`, rejects any `userType !== 'HUMAN'`, so agent tokens — including the requester — always 403 regardless of `isAdmin`) AND `canDecideApproval` (`approvals.ts:72-86`): `user.isAdmin`, or, when `projectId` is set, the project's `ownerId` or a member of `teamMemberIds`; `projectId === null` ⇒ admin-only (`approvals.ts:77`). The **403 entitlement check deliberately precedes the 409 pending-state check** (`approvals.ts:170-191`) so a non-entitled caller cannot probe an approval's state via status code; the 404 stays first because ids are unguessable cuids (`approvals.ts:20-24`). Denied attempts are audit-logged as `approval.decide.denied` (`approvals.ts:172-186`).

## Where it's enforced

- `server/src/connectors/proxy.ts:36-45` — bearer must be an active `byoa_` agent token; `proxy.ts:59-74` — `connectorPermission` row required, `allowedActions` allowlist honored.
- `server/src/connectors/proxy.ts:91-117` — task resolution + authorization before the approval gate; `proxy.ts:124-204` — input, hash-bound reuse window, then creation.
- `server/src/routes/approvals.ts:72-86` — `canDecideApproval` (exported, unit-testable); `approvals.ts:154-224` — decide route ordering (400 → 404 → 403 → 409).
- `server/src/routes/approvals.ts:63-65,92-124` — `projectMembershipWhere` and `GET /` project-scoping; `approvals.ts:130-147` — `GET /:id` reusing `canDecideApproval` before returning the row.
- `server/src/__tests__/approvals.test.ts` — security suite labelled `d065de21` (test file line 2) covering: admin/owner/team-member 200; unrelated human 403 with `update` not called; agent token 403 even with `isAdmin`; requester self-approve 403; `projectId=null` admin-only; 403-before-409 ordering; GET routes reject agent tokens (line 318). A second labelled block, `946fa940` (from line 357), pins the read-scoping fix: admin list sees everything unfiltered; non-admin list constrained to owned/team-member projects; a `taskId` filter only narrows past the project constraint, never widens it; a human with no projects sees nothing (including unscoped approvals); `GET /:id` applies the same decide-entitlement to reads. Mutation-check intent is documented in both test headers.
- Decide-side hardening landed in commit `00be0d0` (PR #177, label `d065de21`). Read-side scoping landed in commit `1253285` (PR #180, label `946fa940`).

## Connector call sequence

`POST /api/connectors/:connectorId/actions/:actionId` runs its gates in a fixed order, and each one answers with its own status: a missing or inactive agent token 401 (`proxy.ts:35-45#"Invalid agent token"`), an unknown connector or action 404 (`proxy.ts:47-57#"Action not found"`), a missing `ConnectorPermission` row or an action outside `allowedActions` 403 (`proxy.ts:59-74#"Agent not permitted for this action"`), an unknown `taskId` 404 and a task not assigned to the agent 403 (`proxy.ts:91-117#"authorizedTask = task;"`). For an action with `requiresApproval`, an `approvalReason` that is present and not a string or longer than 1,000 characters 400 first (`proxy.ts:136-145#"approvalReason must be a string of at most"`), an input with no canonical form 400 (`proxy.ts:159-170#"Action input cannot be canonicalised"`), and an approved request from the last 24 hours for the identical input is reused; otherwise a pending `ApprovalRequest` is created and the call ends with 202 (`proxy.ts:130-284#"Approval request created."`). Only then is the integration token resolved, 503 when no usable token is found (`proxy.ts:305-313#"Integration not connected or token expired"`), the provider called (`proxy.ts:329#"fetch(url, fetchOptions)"`) and a `connector.<actionId>` audit row written (`proxy.ts:342-344#"connector."`); the reply is 200, or 502 when the provider failed (`proxy.ts:352#"200 : 502"`). The diagram shows that order and where an approval is created, reused or ends the call.

```mermaid
sequenceDiagram
    participant Agent as Agent (byoa_ bearer)
    participant Proxy as connectors/proxy.ts
    participant DB as Prisma
    participant Provider as Provider API
    Agent->>Proxy: POST /api/connectors/:connectorId/actions/:actionId
    Proxy->>DB: agent token lookup (401)
    Note over Proxy: registry: connector, action (404)
    Proxy->>DB: ConnectorPermission, allowedActions (403)
    opt taskId in the body
        Proxy->>DB: load task, check the agent is the assignee (404, 403)
    end
    opt action.requiresApproval
        Note over Proxy: approvalReason present and not a string, or over 1,000 characters: 400, no lookup, no row
        Note over Proxy: input with no canonical form: 400, no lookup, no row
        Proxy->>DB: approved ApprovalRequest for this exact input (hash) from the last 24 h?
    end
    alt approval required and none found
        Proxy->>DB: create ApprovalRequest (pending), audit approval.requested
        Proxy->>DB: room message and inbox items (task with a project room only)
        Proxy-->>Agent: 202 requiresApproval, approvalId
    else approved request found, or no approval required
        Proxy->>DB: audit approval.reused (approved request only)
        Proxy->>DB: resolveToken from IntegrationToken (503)
        Proxy->>Provider: action request with the OAuth bearer
        Provider-->>Proxy: response
        Proxy->>DB: audit connector.actionId
        Proxy-->>Agent: 200, or 502 when the provider failed
    end
```

## What breaks it

- **FIXED (agent-tasks `946fa940`, commit `1253285`, PR #180): read access is now membership-scoped.** `GET /api/approvals` (`approvals.ts:92`) filters non-admins to approvals of projects they own or are a team member of, via the shared `projectMembershipWhere` predicate (`approvals.ts:63-65`, applied `approvals.ts:105-111`); admins still see everything unfiltered, and unscoped approvals (`projectId === null`) stay admin-only. `GET /api/approvals/:id` (`approvals.ts:130`) now reuses the decide entitlement (`canDecideApproval`, `approvals.ts:138-141`) and 403s a non-entitled human before the row — including its `actionInput` — is ever returned. Before this fix, any authenticated human (admin or not, project member or not) could list every project's approvals and fetch any approval by id; do not reintroduce that by weakening or removing `projectMembershipWhere`/`canDecideApproval` on these routes.
- **Bypassing the proxy's task authorization** (e.g. adding a second creation site, or writing `taskId`/`projectId` from unvalidated input) breaks invariant 2: because `taskId` has no FK, a forged taskId/projectId silently grants decide rights to an arbitrary project's members and posts notifications into a foreign room.
- **Reordering the decide checks** (409 before 403) reintroduces the state-probing side channel the tests pin (`approvals.test.ts:274-293`).
- **Weakening `requireHuman` or `canDecideApproval`** reverts to the pre-`00be0d0` broken-access-control state where any authenticated caller, including the requesting agent's own token, could decide any approval (`approvals.ts:4-6`).
- **Changing the 24h reuse key** (any of `requestedBy`/`connectorId`/`actionId`/`taskId`/`inputHash`, the `approved` status filter, or the `createdAt` cutoff at `proxy.ts:147-182`) widens or narrows the no-reprompt window; note a `null`-task approval never satisfies a task-scoped call and vice versa, since the `taskId` match is exact.
- **Dropping `inputHash` from that query, hashing something other than the input that is executed, or letting a `null` hash match** turns an approval for one input into a 24h licence for any input of the same action, taskId and caller: an approved `sharepoint.delete` of item A would delete any other item with the task creator's OAuth token. The hash must stay a condition of the query (not a filter after it), must be computed over the same `rawInput` the provider call uses (`proxy.ts:124-127,316`), and a row without a hash must authorise nothing. The canonical form in `inputHash.ts` must keep key order irrelevant and everything else (values, extra keys, nesting, array order, string vs number) relevant; `server/src/__tests__/connectorProxyApproval.test.ts` and `connectorInputHash.test.ts` pin each case.
- **The approver sees the bound input; the notifications link to it but do not carry it.** `client/src/pages/ApprovalsPage.tsx` renders `actionInput` minus `approvalReason` and `taskId` (the two fields left out of the hash, `proxy.ts:124-127`) in `client/src/components/ApprovalBoundInput.tsx` as plain-text JSON under its own label, apart from the agent's free-text `reason` (not part of the hash, and rendered through the same `escapeInvisible` with the same warning line, so its control, format and bidi characters, the letters and symbols that render as blank space (the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, the Braille pattern blank U+2800, the combining grapheme joiner U+034F and the Khmer inherent vowels U+17B4 and U+17B5) and the variation selectors (U+FE00-U+FE0F, U+180B-U+180D, U+180F, U+E0100-U+E01EF), except one selector directly after a base, and the unassigned default-ignorable code points (U+2065, U+FFF0-U+FFF8 and U+E0000-U+E0FFF apart from the tag characters U+E0001 and U+E0020-U+E007F and the variation selectors just named), are shown escaped), truncated to 20 lines or 1,500 characters with an expand button. Both the room banner (`client/src/components/chat/SystemMessageBanner.tsx:28-35`) and the inbox item (`proxy.ts:269`) link to `/approvals`; neither carries the input. The inbox item's `message` is the reason copied by `proxy.ts`, and it is shown through `escapeInvisible` (with a compact marker) in `client/src/pages/InboxPage.tsx`, `client/src/pages/DashboardPage.tsx` and `client/src/components/ui/NotificationCenter.tsx` via `client/src/components/EscapedMessage.tsx`. Values are shown with control, format and bidi characters, the letters and symbols that render as blank space (the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, the Braille pattern blank U+2800, the combining grapheme joiner U+034F and the Khmer inherent vowels U+17B4 and U+17B5) and the variation selectors (U+FE00-U+FE0F, U+180B-U+180D, U+180F, U+E0100-U+E01EF) and the unassigned default-ignorable code points named above, except exactly one selector directly after a base, escaped as `\uXXXX` (with a warning line), and an array body is shown as the object with numeric keys the server hashes. `GET /api/approvals` and `GET /api/approvals/:id` return `actionInput`. Keep the card's filter equal to the server's: a field the server hashes but the card hides would let an approver authorise something unseen.
- **Trusting `ApprovalRequest.taskId` as a live reference** anywhere new: it is a bare `String?` (`schema.prisma:760`) -- task deletion leaves dangling ids; `requestedBy` is relationally guaranteed only for a **pending** approval. Since task `eb405d43`, `requestedBy` is nullable with `onDelete: SetNull` (`schema.prisma:761,777`): `DELETE /api/auth/me` (`routes/auth.ts`) deletes a still-pending approval from a self-deleting requester outright, but nulls `requestedBy` on a **decided** (approved/rejected) one instead, so it survives as the audit record. No live authz path reads `requestedBy` on a decided row (`canDecideApproval` keys on `projectId`/`isAdmin`, and a decided request cannot be re-decided, `approvals.ts:170-191`'s 409), so this does not reopen the self-approve or entitlement checks above; do not add a new one that assumes `requestedBy` is always non-null.
