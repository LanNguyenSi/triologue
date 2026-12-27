---
type: invariant
title: "Self-deletion data retention: what DELETE /api/auth/me removes, anonymises and keeps"
description: The exact statement of what account self-deletion does to every table, column and file that can hold the deleted user's id or personal text, with a one-line reason per kept item, including the opt-in that also deletes the user's messages.
tags: [gdpr, self-delete, retention, prisma, privacy]
timestamp: 2026-12-27T07:52:41Z
sources:
  - server/src/lib/serviceAccounts.ts
  - server/src/routes/auth.ts
  - server/src/services/mentionLimiter.ts
  - server/prisma/schema.prisma
  - server/src/utils/logger.ts
  - server/src/services/socketService.ts
  - server/src/routes/upload.ts
  - server/src/integrations/teams/teamsSync.ts
  - scripts/backup.sh
  - scripts/pre-deploy-backup.sh
  - server/src/__tests__/auth-self-delete.test.ts
  - server/src/__tests__/auth-self-delete-pii-scrubs.test.ts
  - server/src/__tests__/auth-self-delete-other-owners.test.ts
  - server/src/__tests__/auth-self-delete-remaining-decisions.test.ts
  - client/src/pages/SettingsPage.tsx
  - server/src/__tests__/mentionLimiter.test.ts
---

# Self-deletion data retention

This is the statement of what `DELETE /api/auth/me` (`server/src/routes/auth.ts`)
does with the data that references the deleting user. It is a description of
current behaviour, not a legal position: no row below claims a legal basis
for keeping or removing anything. Each kept or changed item below records an
operator decision with its reason. Anything not listed is either not personal data or was not found to
reference a user by id or by the user's own text.

The route runs one database transaction (a batch `$transaction([...])`,
statements in the order the route lists them, `user.delete` last), then
best-effort cleanups after the commit (the Redis mention counter and the
upload files of the deleted attachments). The request body carries the
password and, optionally, `deleteMessages` (see Opt-in message deletion). If any statement in the
transaction fails, none of it is applied and the user still exists.

How the inventory was enumerated: every model and column in
`server/prisma/schema.prisma` that is a relation to `User` or a plain string
or string array that stores a user id was listed, then each write path was
read (`rg` over `server/src`, excluding tests, for the column name). Text
columns were listed when a user's own words are stored in them. Logs, cache,
files and backups were listed from the code that writes them.

## Removed

By an explicit statement in the transaction:

- Invite codes this user created that nobody redeemed (`useCount` is 0).
- `agent_tokens` this user registered (this also revokes the bearer token of
  the agent), `integration_tokens` created by or assigned to this user, and
  `connector_permissions` belonging to this user.
- `approval_request` rows this user requested that are still pending.
- `inbox_items` this user triggered (`actorId`) in other users' inboxes. They
  carry an excerpt of this user's text, and the `SetNull` on `actorId` alone
  would erase only the key, so they are deleted before the user row.
- `agent_memory_entries` this user created that have no project or sit inside
  a project this user owns, except entries of scope `GLOBAL` (see Anonymised).
  The creator foreign key is `SetNull`, which alone would keep them, so they
  are deleted explicitly. Entries this user created inside another owner's
  project are not touched here.
- The user row itself.

By an `onDelete: Cascade` foreign key: room participation, reactions, typing
status, `user_secrets`, `user_file_sources`, `user_plugin_preferences`, the
user's own inbox, and the projects the user owns with everything inside them
(tasks, whoever created them, task attachments, plugin module instances and
runs, project plugin links, project attachments, agent memory entries). Data
that other people put into a project this user owns goes with the project.

Rows inside projects other people own are **not** removed (see Anonymised).

### Opt-in message deletion

`DELETE /api/auth/me` reads an optional boolean `deleteMessages` from the
request body; it defaults to false, and any non-boolean value (including the
strings `"true"` and `"false"`) is rejected with 400 before anything is
touched. In the Settings page it is a checkbox, unchecked by default.

Without it (the default) the user's messages stay with their content,
`aiContext` and `researchTag` and a null sender (see Kept): other people's
rooms and conversations depend on them.

With `deleteMessages: true`, in the same transaction and before the user row
is deleted, every message the user sent gets `content` replaced by the fixed
placeholder `[deleted]` (the column is required), `aiContext` and
`researchTag` cleared and `isDeleted` set to true, and the user's
`message_attachments` rows are deleted. Setting `isDeleted` alone would not
hide anything, because the room message list returns soft-deleted rows with
their content, and the clients do not read the flag; the content has to go.
The upload files of the removed attachment rows are unlinked after the commit
by the same guarded helper as the other upload files (see Outside the
database). The scope is every message the user sent, in any room, including
rooms nobody else uses. Reactions other people left on those messages, their
replies, and pin state stay. No socket event is emitted for the change, so a client
that is connected to the room at that moment keeps showing the original
content until it reloads the room. This window is kept on purpose: the
messages are already gone from the database and every later fetch returns the
placeholder, and a broadcast would be a second code path in this transaction
for a state that ends on the next reload.

## Anonymised (the row stays, the reference or the personal text goes)

- `agent_audit_log`: `agentId` becomes null (`onDelete: SetNull`), `details`
  of the user's own rows becomes JSON null, and the `assignedTo` key naming
  the user is removed from other rows. See Invariant 6 in
  [Prisma data-model invariants](prisma-data-model-invariants.md) for the
  residuals that stay.
- `invite_codes`: `createdById` becomes null (`SetNull`); `usedById` becomes
  null on every code the user redeemed; `note` becomes null on used codes the
  user created and on single-use codes (`maxUses` is 1) the user redeemed (a
  note can hold an email). A used code the user created stays as a record
  that it was redeemed, and stays deactivated. Whether a code counts as used
  is decided by its `useCount`, not by `usedById`, so a code whose redeemer
  deleted first is still kept, deactivated, when its creator deletes later.
- `approval_request`: `requestedBy` becomes null (`SetNull`); `decidedBy` and
  `decisionNote` become null on decisions the user made. The row, its status
  and `decidedAt` stay as the record that a decision was made.
- `project_secrets.createdBy` on secrets in projects the user does not own
  becomes null (operator decision: the secret belongs to the project, the
  creator reference does not). The column has no foreign key, so an explicit
  statement nulls it and the column is nullable since the migration that
  added the statement; clients render a null creator as a deleted user.
  Secrets in projects the user owns go with the project.
- Agent `User` rows the user registered stay, deactivated (they were already
  deactivated; their tokens are deleted above), with `displayName` replaced by
  `Deleted agent` and `username` replaced by `agent-<user id>`, because the
  original values may embed the human's name. The full id is used instead of
  a short one so the replacement can never collide with the unique username
  constraint. Mentions of an agent go through `agent_tokens.mentionKey`, and
  those rows are deleted, so nothing resolves a renamed agent by username
  afterwards. The exception is the service-account usernames, defined once
  as `SERVICE_ACCOUNT_USERNAMES` in `server/src/lib/serviceAccounts.ts`
  (`gateway` and `gateway-agent-001`): the gateway bearer check in
  `routes/agents.ts` accepts a token only for a user with one of them, and
  `routes/rooms.ts` and `routes/users.ts` hide such a user from user lists by
  that name. A gateway account the user registered therefore keeps its
  username (it is a service account); only its `displayName` is replaced, and
  it still ends deactivated with its tokens deleted. Registering that name
  afterwards still answers 409 `Username already taken.`, because
  `POST /api/auth/register` checks uniqueness before it refuses a reserved
  name; a reserved name that no account holds is refused with 403
  `This username is reserved.`, so the name stays unavailable either way. Messages the agent sent keep their
  sender row, now with the placeholder names.
- Rows the user created inside projects owned by other people stay, with the
  creator column null (`onDelete: SetNull`, nullable columns):
  `tasks.createdBy`, `plugin_module_instances.createdBy` (and the runs hanging
  off such an instance), `plugin_module_runs.startedBy`,
  `project_plugin_links.linkedBy`, `project_attachments.uploadedBy` and
  `agent_memory_entries.createdBy`. Clients render a null creator as a deleted
  user. The row's own content (task title and description, attachment
  filename, memory payload) is the project's data and stays. All six use
  `SetNull` rather than reassigning to the project owner: a null creator is
  honest, whereas an owner id would claim the owner authored the row.
- `agent_memory_entries` of scope `GLOBAL` the user created stay with
  `createdBy` null (operator decision: global memory is shared knowledge, not
  the user's personal data), including project-less ones. A `GLOBAL` entry
  that sits inside a project the user owns still goes with that project.
- `tasks.assignedTo` naming the user on tasks in projects the user does not
  own is reassigned, in the same transaction, to that project's owner. The
  exception is an owner that is not a human (`userType` other than `HUMAN`)
  and a task with a third-party creator (neither the deleted user nor the
  owner): the creator becomes the assignee when the creator is usable (the
  account exists, is active, is not deleted and is in the project's
  `teamMemberIds`); otherwise the owner is the assignee and `tasks.createdBy`
  is set to null in the same statement. Reason: the connector proxy resolves
  connected accounts through `tasks.createdBy`, and an agent owner must not be
  the assignee of a task a third party still created (the rule `updateTask`
  enforces). The usable check sees the deactivation of the deleted user's
  agents and the removal of the user from `teamMemberIds`, which run earlier
  in the transaction. A task without a creator, or created by the deleted user
  or the owner, goes to the owner; a creator that is the deleted user is
  nulled by the user delete, so the proxy gets no creator and no tokens. Each
  such task gets one `agent_audit_log` row as the timeline note
  (`resourceType` `task`, `action` `task.assignee_reassigned`, `agentId` null,
  `details` `{ reason: "assignee_account_deleted", assignedTo: <new assignee id> }`;
  the deleted user's id is not written). Tasks assigned to the user inside
  projects the user owns are deleted with the project.
- `tasks.reviewedBy` becomes null where it names the user (no reviewer).
- The user's id is removed from every `projects.teamMemberIds` and every
  `agent_tokens.sharedWith` array.
- `messages.senderId` and `pinnedById`, `agent_memory_entries.updatedBy` and
  `plugin_installations.updatedBy` become null (`SetNull`). Message content
  is a separate item, below.
- `threads.createdBy` becomes null (`SetNull`, nullable column with a foreign
  key to `users`) on every thread the user created, in any room. The thread
  stays in its room with its `title` and its `rootMessageId`; readers see a
  null creator. A thread with a null creator can be resolved only by a room
  owner or admin or a system admin (`PATCH /api/rooms/:roomId/threads/:threadId`).
- The user's mention counter for the current UTC day (a Redis key) is removed
  after the commit, best effort: a failure is logged and never fails the
  request. Counters of earlier days have already expired at their UTC midnight.

The scrubs of columns without a foreign key (`usedById`, `decidedBy`,
`reviewedBy`, `teamMemberIds`, `sharedWith`) remove the id at deletion time
only. A later or stale write that names the id again is not prevented.

## Kept

| What | Why it is kept |
| --- | --- |
| `messages` content, `aiContext`, `researchTag` (sender becomes null), unless the user opted in to message deletion | Other people's rooms and conversations depend on it; the opt-in removes it on request (see Opt-in message deletion). |
| `message_attachments` filename and url, unless the user opted in | Follows the message it belongs to. |
| `rooms.name` and `rooms.description` typed by the user | Kept on purpose: the room is shared, it has no owner column, and the text names a room other people use rather than the deleted user. |
| `threads.title` of the threads the user created | User-typed text of the same class as `rooms.name` and `rooms.description`: the thread belongs to the room's conversation and the `createdBy` link to the deleted user is gone. Kept by operator decision: the title belongs to the conversation of the room. |
| Title and description the user edited into other owners' tasks | The project owner's data. |
| `task_attachments.uploadedBy` and filename | Plain required column, part of the task. |
| The upload files of attachment rows that stay (for example attachments the user uploaded into other owners' projects) | The row stays, so does the file it points at. |
| `project_secrets.lastUsedBy` | Kept on purpose: nothing in `server/src` writes it, so in practice it holds no deleted user's id. Revisit if a writer is ever added. |
| `connector_permissions.grantedBy` naming the user | The record of who authorised an agent. |
| `web_hook_configs.reviewerAgentId` | Nothing in `server/src` writes it. |
| Agent `User` rows the user registered | Kept deactivated so rooms and history that reference them stay coherent; username and display name are replaced (see Anonymised), except that a gateway service account keeps its username. Other fields, such as an avatar, are not touched. |
| `invite_codes.note` on codes this user neither created nor redeemed as a single-use code (for example an unused code, or a single-use code a third person redeemed) whose note mentions this user's email | Matching free text is not attempted. |
| `invite_codes.note` on multi-use codes (`maxUses` above 1) another user created and this user redeemed | The note is the creator's label for the whole code, can carry project routing, and the code stays active for later redeemers; `usedById` is still nulled. |
| `agent_audit_log` residuals | User-typed text copied into another actor's audit row, the slug of a user-typed room name inside `roomId`, and an `assignedTo` audit row (a task update or a reassignment row) written after the scrub ran. See Invariant 6. |

## Outside the database

- **Logs.** `logs/combined.log` and `logs/error.log` (winston,
  `server/src/utils/logger.ts`) can contain usernames, user ids and invitee
  emails. They are bounded by size only (about 10 MB, at most 5 files each) and
  have no time limit; because the api keeps them in a named volume they also
  outlive a deploy (an api container recreate keeps them), so a username or an
  invitee address written before a deploy is still on disk after it. Nothing is
  scrubbed on deletion.
- **Redis.** There is no message cache: a chat message is never written to
  Redis. The `online_users` presence set entry is removed when the user's last
  socket disconnects; the user's mention counter for the current UTC day is
  removed after the commit (see Anonymised). Sockets that are already connected
  are not closed on deletion.
- **Upload files.** After the commit, best effort, the files in `server/uploads`
  of the `project_attachments` and `task_attachments` rows deleted with the
  user's own projects, and of the `message_attachments` rows deleted by the
  message opt-in, are unlinked. The URLs are collected inside the
  transaction, before the deletes. Only a URL of the exact form
  `/uploads/<one segment>` is acted on, the file name is resolved with
  `basename` and must sit directly in `server/uploads`, and a file is kept
  while any surviving `project_attachments`, `task_attachments` or
  `message_attachments` row still references the same upload (matched as a
  literal suffix: the last `/uploads/<name>` segment of the stored URL is
  compared with `/uploads/<name>` by equality, so backslash, percent and
  underscore in a name are never read as pattern characters). The lookup is
  batched, one query per table for all collected files, so each table is
  scanned once however many files there are, not once per file (the cost no
  longer grows with the number of files; with a single file it is higher than
  the old per-file count, see the CHANGELOG); when that lookup fails every
  file is kept. A failure
  is logged and never fails the request. Files of rows that stay (see Kept) are
  not unlinked, and a file uploaded into one of the user's projects in the
  instant between the URL collection and the commit is left on disk.
- **Backups.** `scripts/backup.sh` rotates dumps and the uploads archive
  (`*.uploads.tar.gz`) by count and age with the
  defaults in the script (it still sweeps any `*.api_data.tar.gz` an older
  version left behind, so those age out); a dump taken before the deletion still contains the
  user, and an uploads archive taken before it still contains the files of the
  deleted attachments. When `BACKUP_REMOTE_CMD` is set, copies of these files
  also sit off-host, outside the script's rotation. Relay deploys also write
  a database dump to `backups/pre-deploy/` (`scripts/pre-deploy-backup.sh`);
  those dumps keep a deleted user's data too, up to `KEEP_PRE_DEPLOY` (default
  5) of them, and `backup.sh`'s age pass (`KEEP_DAYS`) also removes them. No
  purge of existing backups is done. Both scripts end each dump with two
  comment lines that hold a salted scrypt fingerprint of `ENCRYPTION_KEY` and
  `INTEGRATION_ENCRYPTION_KEY` (or `not-set`), computed in the `api` container.
  They hold no key and no personal data, so they change nothing in the
  retention picture above; see
  [secrets-and-encryption-keys.md](secrets-and-encryption-keys.md).
- **Microsoft Teams.** Messages that an earlier version posted to a Teams
  channel (`[senderName] content`) cannot be recalled by this service. Agent
  messages are no longer posted to Teams.
- **Client.** Data the browser stored locally (token, preferences) is not
  inspected or cleared by the server.

## Verification

`server/src/__tests__/auth-self-delete-pii-scrubs.test.ts` seeds, per
scrub, a fixture for the deleting user and a control row of the same shape
belonging to other users, deletes through the route, and asserts both.
`server/src/__tests__/auth-self-delete-other-owners.test.ts` does the same for
the six relations above (the row in another owner's project survives with the
creator null, the row in the user's own project is gone, a control row of
another user is unchanged), the project-less memory entry (a `GLOBAL` one
survives, a non-`GLOBAL` one is gone), the assignee reassignment with its
audit row, and the upload-file unlinking (own-project files unlinked,
still-referenced files and nested, absolute and `../` URLs untouched, and the
still-referenced check matching a backslash or underscore in a file name
literally).
`server/src/__tests__/auth-self-delete-remaining-decisions.test.ts` covers the
message opt-in (absent, false and true, the strict boolean check, attachments
and their files, a file another row still references), the
`project_secrets.createdBy` null and the agent rename (including a gateway
account that keeps its username, so registering it again answers 409), each
with a control row of another user.
`server/src/__tests__/auth-self-delete.test.ts` proves every statement rolls
back when a later one fails, including the memory delete, the reassignment, the
file unlink, the opt-in message scrub, the secret null and the agent rename. `server/src/__tests__/mentionLimiter.test.ts`
covers the counter cleanup helper.
