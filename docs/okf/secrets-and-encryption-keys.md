---
type: invariant
title: Secrets and encryption keys, two keys for two kinds of stored credential
description: ENCRYPTION_KEY encrypts user and project secrets (AES-256-GCM in the versioned v2 form, key derived per owner or project; rows in the old AES-256-CBC form stay readable) and is required at startup; INTEGRATION_ENCRYPTION_KEY encrypts OAuth integration tokens (AES-256-GCM) and is optional until a connector is used. Stored user and project secrets are write-only through the API, and nothing in the server decrypts them.
tags: [secrets, encryption, configuration, integrations, security]
timestamp: 2026-12-20T08:14:54Z
sources:
  - server/src/utils/encryption.ts
  - server/src/utils/gcm.ts
  - server/src/routes/secrets.ts
  - server/src/routes/projects.ts
  - server/src/services/tokenManager.ts
  - server/src/utils/env-validation.ts
  - server/src/index.ts
  - server/prisma/schema.prisma
  - .env.example
  - server/.env.example
  - Makefile
  - server/scripts/local-env.js
---

# Secrets and encryption keys

## The invariant

Two environment variables encrypt two disjoint sets of stored credentials. Neither key ever encrypts the other's data, and the two use different key derivations and ciphertext formats; new user and project secrets share the AES-256-GCM cipher step with the token code (`server/src/utils/gcm.ts`), but never a key or a stored form.

| | `ENCRYPTION_KEY` | `INTEGRATION_ENCRYPTION_KEY` |
|---|---|---|
| Encrypts | `UserSecret.encryptedValue` and `ProjectSecret.encryptedValue` | `IntegrationToken.accessToken` and `IntegrationToken.refreshToken` |
| Code | `server/src/utils/encryption.ts` | the private `encrypt`/`decrypt` in `server/src/services/tokenManager.ts` |
| Shared cipher step | `server/src/utils/gcm.ts` (new values) | `server/src/utils/gcm.ts` |
| Cipher | AES-256-GCM, random 12-byte IV, 16-byte auth tag (rows written before the change: AES-256-CBC, random 16-byte IV, no integrity check) | AES-256-GCM, random 12-byte IV, 16-byte auth tag |
| Key | HMAC-SHA-256 under the key string over a fixed purpose label and the salt (old CBC rows: SHA-256 of the key string plus the salt) | SHA-256 of the key string |
| Stored format | `v2:iv:authTag:ciphertext` (hex; old rows: `iv:ciphertext`) | `iv:authTag:ciphertext` (hex) |
| At startup | required, the process exits when unset | optional, a warning when unset |
| Read back by the server | never | on every token lookup and refresh |

`ENCRYPTION_KEY` side: new values are written with AES-256-GCM through the cipher step shared with the token code (`server/src/utils/gcm.ts:9#"aes-256-gcm"`), in the form `v2:iv:authTag:ciphertext` (`server/src/utils/encryption.ts:60-63#"[VERSION, iv.toString('hex')"`). The marker `v2` contains a non-hex character, so no old row can carry it. A missing key throws on every call, in both directions, before the value is looked at (`server/src/utils/encryption.ts:31-34#"ENCRYPTION_KEY is not configured"`). The key of the new form is an HMAC under the variable over a fixed purpose label and the salt (`server/src/utils/encryption.ts:45-47#"createHmac('sha256', getEncryptionKey())"`).

Old rows (`iv:ciphertext`, AES-256-CBC) stay readable without a data migration: `decryptSecret` picks the path from the exact form (four parts led by `v2`, or exactly two hex parts, anything else is `Invalid encrypted format`), checks every hex part strictly, and decrypts the old form with its own key, SHA-256 of the variable plus the salt (`server/src/utils/encryption.ts:39-40#"getEncryptionKey() + salt"`, `server/src/utils/encryption.ts:70#"parts[0] === VERSION"`). The two keys are separate on purpose: with one shared key, someone who knows the plaintext of a new-form value could turn its GCM keystream into an old-form value with a plaintext of their choice. Residual: as long as old rows are readable, somebody with write access to the database can still tamper with an old row or put an old-form value in the place of a new one (CBC detects nothing); saving a secret again rewrites it in the new form (`server/src/utils/encryption.ts:95-101#"LEGACY_ALGORITHM"`).

`INTEGRATION_ENCRYPTION_KEY` side: GCM with a 12-byte IV and 16-byte tag (`server/src/utils/gcm.ts:11-12#"GCM_AUTH_TAG_LENGTH = 16"`), the key is the SHA-256 of the variable with no salt, and a missing key throws at first use (`server/src/services/tokenManager.ts:26-30#"createHash('sha256').update(key)"`). The output carries the auth tag between IV and ciphertext (`server/src/services/tokenManager.ts:32-35#"authTag.toString('hex')"`). `storeToken` encrypts both tokens before the write (`server/src/services/tokenManager.ts:111-112#"encrypt(tokens.refreshToken)"`).

## The salt binds a secret to its owner or project

`encryptSecret(value, salt)` mixes the salt into the key, so a ciphertext only decrypts with the same salt:

- User secrets (`/api/secrets`) use the owner's user id, on create and on update (`server/src/routes/secrets.ts:148#"encryptSecret(value, userId)"`, `server/src/routes/secrets.ts:219#"encryptSecret(value, userId)"`). Linking a user secret to a project (`projectId`) does not change the salt.
- Project secrets (`/api/projects/:id/secrets`) use the project id (`server/src/routes/projects.ts:2397#"encryptSecret(value, req.params.id)"`, `server/src/routes/projects.ts:2481#"encryptSecret(value, req.params.id)"`).

No route moves an existing ciphertext to another user or project; any future code that does must re-encrypt the value with the new salt.

## Stored secrets are write-only through the API

The API accepts a secret value on create and update and never returns it, in plaintext or encrypted form:

- Create and update responses strip `encryptedValue` (`server/src/routes/secrets.ts:160#"encryptedValue: _"`, `server/src/routes/projects.ts:2409#"encryptedValue: _"`).
- The list and single-secret reads build their response from an explicit field list without `encryptedValue` (`server/src/routes/secrets.ts:96-105#"updatedAt: s.updatedAt"`, `server/src/routes/secrets.ts:187-196#"updatedAt: secret.updatedAt"`, `server/src/routes/projects.ts:2439-2441#"name: s.name"`).
- `decryptSecret` has no caller in `server/src`; only two test files call it, `server/src/__tests__/encryption.test.ts` and `server/src/__tests__/secrets.test.ts` (`rg -n 'decryptSecret' server/src`). The `lastUsedAt` and `lastUsedBy` columns of both secret tables are likewise never written in `server/src`.

So no running code path depends on reading a stored user or project secret back. A changed `ENCRYPTION_KEY` breaks no request today, but every value stored under the old key becomes permanently unreadable for any consumer added later.

The columns are plain strings in the schema (`server/prisma/schema.prisma:508-512#"encryptedValue String"` for `ProjectSecret`, `server/prisma/schema.prisma:543-547#"encryptedValue String"` for `UserSecret`, `server/prisma/schema.prisma:285-291#"refreshToken String?"` for `IntegrationToken`); the encryption happens only in the route and service code above. Other credential columns are outside both keys: `AgentToken.token` (`server/prisma/schema.prisma:255#"Secret bearer token"`), `AgentToken.webhookSecret` (`server/prisma/schema.prisma:267#"Per-agent webhook secret"`) and `McpConnection.apiKey` (`server/prisma/schema.prisma:324-329#"apiKey"`) are stored as given, so a database dump holds them in clear text.

## Startup and configuration

- `validateEnvironment()` runs at module load of `server/src/index.ts` (`server/src/index.ts:65#"validateEnvironment()"`). `ENCRYPTION_KEY` is in its required list (`server/src/utils/env-validation.ts:142-145#"'ENCRYPTION_KEY'"`), and a required variable that is unset, empty or only whitespace counts as missing and exits the process (`server/src/utils/env-validation.ts:163-167#"process.exit(1)"`). `INTEGRATION_ENCRYPTION_KEY` is in the optional list (`server/src/utils/env-validation.ts:153-156#"'INTEGRATION_ENCRYPTION_KEY'"`), which only logs a warning (`server/src/utils/env-validation.ts:202-205#"(using default)"`).
- A second check rejects weak secrets. `JWT_SECRET` and `ENCRYPTION_KEY` must be at least 32 characters (`server/src/utils/env-validation.ts:11#"MIN_SECRET_LENGTH = 32"`) and must not equal a placeholder from either example file (`server/src/utils/env-validation.ts:18-23#"'your-32-byte-secret-for-secret-encryption'"` lists them). A failure names the variable and the rule, never the value, and exits the process (`server/src/utils/env-validation.ts:170-175#"process.exit(1)"`). There is no `NODE_ENV` exception; the test setup supplies long non-placeholder values instead. A unit test pins the list against both example files, which ship the placeholder `ENCRYPTION_KEY` (`.env.example:20#"ENCRYPTION_KEY=your-32-byte"`, `server/.env.example:10#"ENCRYPTION_KEY="`).
- Two more checks sit beside the signing secrets and are not part of the 32-character rule. The seed (not `validateEnvironment()`) refuses to create the admin with an `ADMIN_PASSWORD` that is unset, blank, equal to the `.env.example` placeholder or shorter than 12 characters, and only warns about a weak value when the admin already exists, meaning the user named `ADMIN_USERNAME` (a renamed or deleted admin is the create case again) (`server/src/utils/env-validation.ts:49-58#"return null"` holds the rule, `server/src/utils/env-validation.ts:76-93#"keep a strong ADMIN_PASSWORD"` the decision; see [bootstrap-seed-and-default-identities.md](bootstrap-seed-and-default-identities.md)). `validateEnvironment()` only warns, once per start and without the value, when the password inside `DATABASE_URL` or `POSTGRES_PASSWORD` equals a placeholder database password, either the one in `.env.example` or `password` from `server/.env.example` (`server/src/utils/env-validation.ts:188-195#"Change it in Postgres"`); it never refuses, because an existing Postgres volume keeps the password it was created with and `make local-env` does not touch `POSTGRES_PASSWORD`. A unit test pins the admin and database placeholders against the example files (`.env.example:4-5#"DATABASE_URL=postgresql"`, `server/.env.example:2#"DATABASE_URL="`).
- `make local-env` generates a random hex value for `JWT_SECRET` and for `ENCRYPTION_KEY` when `.env` has no such assignment, an empty or whitespace-only value, or a value equal to the one in `.env.example` after trimming surrounding whitespace (`Makefile:63#"local-env.js"`, `server/scripts/local-env.js:136-137#"placeholder.trim()"`). Both files are read with the server's own dotenv, so every dotenv form counts as an assignment (`VAR=value`, indented, `export VAR=value`, `VAR = value`, `VAR: value`, quoted values, a trailing `# comment`) and the last assignment wins; a real value set by the operator in any of these forms is left alone. A regenerated variable's old assignment lines are removed and one `VAR=<hex>` line is appended with the file's own line ending; an unrelated multi-line quoted value (a PEM key) is kept as it is. When the regenerated variable itself cannot be mapped to single lines (its own value spans lines, or an assignment line sits inside another variable's multi-line value), or when the verification read-back of the rewritten content shows dotenv would read something else, the script refuses, names every regenerated variable with its manual line (the default for a defaulted variable, `<64 hex chars>` for a random one, never the generated value), and leaves `.env` untouched. A symlinked `.env` is rewritten at its target. A `.env` copied from `.env.example` therefore no longer keeps the placeholders; a `.env` written by hand still has to carry real values, because the startup check refuses the placeholders. `make dev` and `make dev-full` also run `server/scripts/local-env.js` for `ADMIN_PASSWORD` alone through the `dev-env` target (`Makefile:169#"dev-env"`, `Makefile:175#"ADMIN_PASSWORD"`), with the same rules (a missing, blank or placeholder value becomes a random 64-hex value, never printed), because the seed refuses the placeholder. The same call passes `ADMIN_USERNAME=dev-admin`, a fixed default (not a random value) written only when `ADMIN_USERNAME` is missing or blank and never over a set value, because the seed refuses a blank `ADMIN_USERNAME` and `.env.example` ships it blank; `make local-env` itself still handles only the two secrets.
- Both example files leave `INTEGRATION_ENCRYPTION_KEY` empty and say to keep it stable (`.env.example:76-80#"INTEGRATION_ENCRYPTION_KEY="`, `server/.env.example:36-40#"INTEGRATION_ENCRYPTION_KEY="`).
- `startAutoRefresh()` starts once the server listens (`server/src/index.ts:323#"startAutoRefresh()"`) and runs `refreshExpiring` every five minutes (`server/src/services/tokenManager.ts:374-378#"5 * 60 * 1000"`), which refreshes, and so decrypts the refresh token of, every active integration token that expires within ten minutes (`server/src/services/tokenManager.ts:358-360#"status: 'active', expiresAt"`); a row without a refresh token is marked `error` without a decrypt (`server/src/services/tokenManager.ts:261-262#"No refresh token available"`).

## What breaks it

- **Changing `INTEGRATION_ENCRYPTION_KEY`.** GCM decryption under a different key fails its tag check and throws. `getTokenForUser` does not catch it, so the request that needed the token fails. The auto-refresh catches it and marks the row `error` (`server/src/services/tokenManager.ts:288-290#"markError(token.id"`, `server/src/services/tokenManager.ts:304#"status: 'error'"`). The way back is to reconnect: the OAuth callback overwrites the user's row with tokens encrypted under the new key. Tenant-wide rows cannot be rewritten through the current routes (see [integration-oauth-and-token-scopes.md](integration-oauth-and-token-scopes.md)).
- **Leaving `INTEGRATION_ENCRYPTION_KEY` unset.** The server starts, and the first `storeToken` (the OAuth callback) or the first decrypt of an existing row throws `INTEGRATION_ENCRYPTION_KEY not configured`.
- **Changing `ENCRYPTION_KEY`.** Nothing fails at runtime today (see above), but stored user and project secrets can no longer be decrypted by anything: a new-form value fails its tag check, and an old-form value decrypts to garbage or fails on padding, with no tag to tell which.
- **Running with the placeholder `ENCRYPTION_KEY`.** The startup check refuses it (and a value shorter than 32 characters) and exits. Before the check existed it passed, and secrets were encrypted under a published key; stored values written back then stay readable only under that placeholder. Set a real key (see [environment.md](../environment.md)).
- **Reusing `encryption.ts` for integration tokens, or `tokenManager`'s key for secrets.** Both use the cipher step in `gcm.ts`, but the key derivations and formats differ (four parts led by `v2` versus three hex parts), so neither decrypt can read the other's ciphertext.
