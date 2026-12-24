# Purrmission Bot

> The Discord bot and HTTP API layer for the Purrmission system.

## Overview

This application runs as a Discord bot and an HTTP server simultaneously, providing:

- Credential sync API for the Pawthy CLI
- 2FA/TOTP code management
- Approval gate for protected resources

---

## Features

### 🔑 Credential Sync (Pawthy CLI Backend)

Provides the API for secure secret synchronization:

- Project and environment management
- Guardian-based access control
- Approval workflows for non-guardian access

### 🔐 2FA / TOTP Management

Manage personal-custody 2FA accounts and explicitly consented Resource links.

| Command       | Description                        |
| ------------- | ---------------------------------- |
| `/2fa add`    | Add account via URI, secret, or QR |
| `/2fa list`   | View personal accounts             |
| `/2fa get`    | Get current TOTP code              |
| `/2fa update` | Update backup key (owner only)     |

### 📦 Resource Management

| Command                   | Description                          |
| ------------------------- | ------------------------------------ |
| `/resource register`      | Register a protected resource        |
| `/resource list`          | View resources you own or guard      |
| `/resource fields add`    | Add an encrypted field to a resource |
| `/resource fields list`   | List fields on a resource            |
| `/resource fields get`    | Retrieve a field value               |
| `/resource fields remove` | Remove a field from a resource       |
| `/resource 2fa link`      | Attach a 2FA account to a resource   |
| `/resource 2fa unlink`    | Remove a linked 2FA account          |
| `/resource 2fa get`       | Retrieve the linked 2FA code         |

Resource↔TOTP links require a one-time, seed-version-bound consent from the account owner.
Delegation-consent records grant no reveal authority; delegated reveal remains fail closed until
#122 issues and atomically consumes an exact matching grant. Approval status alone is not authority.

### 🛡️ Guardian Management

| Command / Subcommand                               | Description                  |
| -------------------------------------------------- | ---------------------------- |
| `/guardian add`, `/purrmission guardian add`       | Add a guardian to a resource |
| `/guardian remove`, `/purrmission guardian remove` | Remove a guardian            |
| `/guardian list`, `/purrmission guardian list`     | List resource guardians      |

### ✅ Access Requests

| Command           | Description                                                                        |
| ----------------- | ---------------------------------------------------------------------------------- |
| `/access request` | Request access to a protected resource (autocomplete `resource-id` / `field-name`) |
| `/access approve` | Approve a pending request (autocomplete supported)                                 |
| `/access deny`    | Deny a pending request (autocomplete supported)                                    |

### 🔗 CLI Authentication

| Command       | Description                   |
| ------------- | ----------------------------- |
| `/auth login` | Approve CLI device flow login |

### 👥 Project Membership

| Command                  | Description                                           |
| ------------------------ | ----------------------------------------------------- |
| `/project member add`    | Add a member to a project (autocomplete `project_id`) |
| `/project member remove` | Remove a project member (autocomplete `project_id`)   |
| `/project member list`   | List project members (autocomplete `project_id`)      |

### ✨ Discord UX Highlights

- **Shared UI Kit (`src/discord/ui/`)**: Semantic embed palette (`BRAND`, `SUCCESS`, `WARNING`, `ERROR`, `INFO`, `SECRET`) with automatic enforcement of Discord hard limits (`256`/`4096`/`1024`/`2000`/`25` fields/`100` autocomplete).
- **Spoiler-Protected Copy-Paste Values**: Single-line OTPs and short secrets are delivered in DMs as ``||`value`||``; one-time API keys and multi-line/long secrets use `||```text\n…\n```||` so clicking reveals Discord's native Copy button without injecting zero-width characters.
- **Live Countdowns & Unified Approval Cards**: TOTP 30s expiry windows, approval expirations, and resolved decisions render live `<t:unix:R>` timestamps. `outbox_worker.ts`, `approvalButtons.ts`, and `commands/decision.ts` share a single approval card builder with clean pending → approved/denied transitions and disabled action buttons.
- **Expanded RBAC-Safe Autocomplete**: Supports `resource-id` (duplicate-name disambiguation), `field-name` (authorized metadata-only), `request-id` (decidable pending queue), `project_id` (visibility-filtered `DomainPorts.listProjects`), and `account` (matches name and issuer). Outsiders always receive `[]`.

### 🩺 Diagnostics

| Command                  | Description                                         |
| ------------------------ | --------------------------------------------------- |
| `/check-dm-connectivity` | Verify whether the bot can send you direct messages |

---

## Local Development

### Prerequisites

- Node.js v24.12.0 (pinned in `.nvmrc`)
- PNPM (`corepack enable`)

### Quickstart

All commands below should be run from the workspace root:

```bash
# 1. Configure environment
cp .env.example .env
# Edit .env with your Discord credentials

# 2. Generate Prisma Client (from workspace root)
pnpm prisma:generate

# 3. Run development server (from workspace root)
pnpm dev:purrmission

# 4. Deploy commands (if changed)
pnpm discord:deploy-commands
```

### Environment Variables

| Variable                        | Required | Description                                                |
| ------------------------------- | -------- | ---------------------------------------------------------- |
| `DISCORD_BOT_TOKEN`             | ✅       | Discord bot token                                          |
| `DISCORD_CLIENT_ID`             | ✅       | Discord application ID                                     |
| `DISCORD_GUILD_ID`              | ✅       | Guild for command deployment                               |
| `DATABASE_URL`                  | ✅       | SQLite/PostgreSQL connection (e.g. `file:../data/prod.db`) |
| `ENCRYPTION_KEY`                | ✅       | 32-byte hex for at-rest encryption                         |
| `CREDENTIAL_HMAC_KEYS_JSON`     | Prod ✅  | JSON key ring for credential digests                       |
| `CREDENTIAL_HMAC_ACTIVE_KEY_ID` | Prod ✅  | Active key ID in `CREDENTIAL_HMAC_KEYS_JSON`               |
| `AUDIT_INTEGRITY_KEY`           | ✅       | Purpose-specific 32-byte hex audit HMAC key                |
| `AUDIT_INTEGRITY_KEYS_JSON`     | Optional | Historical audit HMAC key ring JSON                        |
| `OUTBOX_INTEGRITY_KEY`          | ✅       | Distinct 32-byte hex outbox HMAC key                       |
| `OUTBOX_INTEGRITY_KEYS_JSON`    | Optional | Historical outbox HMAC key ring JSON                       |
| `AUDIT_RETENTION_DAYS`          | Prod ✅  | Audit log retention window in days                         |
| `BACKUP_OFFSITE_DIR`            | Prod ✅  | Absolute separately mounted offsite backup directory       |
| `BACKUP_ACTIVE_KEY_ID`          | Prod ✅  | Active key ID in `BACKUP_ENCRYPTION_KEYS_JSON`             |
| `BACKUP_ENCRYPTION_KEYS_JSON`   | Prod ✅  | Dedicated AES-256-GCM backup key ring JSON                 |
| `BACKUP_RETENTION_DAYS`         | Prod ✅  | Offsite backup retention window in days                    |
| `BACKUP_MIN_RECOVERY_COPIES`    | Prod ✅  | Minimum valid backup copies retained                       |
| `BACKUP_MAX_DATABASE_BYTES`     | Prod ✅  | Max SQLite snapshot size in bytes                          |
| `APP_PORT`                      |          | HTTP port (default: `3000`)                                |
| `EXTERNAL_API_URL`              |          | Public API URL for CLI                                     |

### Database

Uses Prisma with SQLite by default. From project root:

```bash
pnpm prisma:studio    # View data
pnpm prisma:deploy    # Reconcile RBAC data, then apply migrations (required deployment path)
```

---

## Modular Layout

```
src/
├── index.ts                 # Bootstrap, graceful shutdown, periodic cleanup/TTL pruning
├── config/                  # env.ts, auditSecurity.ts
├── domain/
│   ├── services/            # approval, callback, resource, resource-credential, secret, totp
│   └── repositories/        # Prisma repositories per aggregate + types.ts
├── discord/commands/        # 8 top-level slash commands & interaction routing
├── http/routes/             # Fastify route plugins (auth, callbacks, credentials, fields, health, projects, requests, totp)
├── infra/                   # Prisma client, AES-256-GCM crypto, rate limiter
└── logging/                 # Shared structured logger & correlation context
```

## API Endpoints

| Endpoint                                               | Method           | Description                                                                                       |
| ------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------- |
| `/health`                                              | GET              | Health check                                                                                      |
| `/api/auth/device/code`                                | POST             | Initiate CLI device flow                                                                          |
| `/api/auth/token`                                      | POST             | Exchange device code for token                                                                    |
| `/api/auth/credentials`                                | GET              | List caller's active credentials                                                                  |
| `/api/auth/credentials/:credentialId`                  | DELETE           | Revoke a caller-owned credential                                                                  |
| `/api/projects`                                        | GET/POST         | Project discovery & creation                                                                      |
| `/api/projects/:id`                                    | GET/PATCH/DELETE | Project detail, update, and recent-auth-gated deletion                                            |
| `/api/projects/:id/transfer`                           | POST             | Project ownership transfer (recent-auth gated, reconciles OWNER mirrors)                          |
| `/api/projects/:id/members`                            | GET/POST         | Project membership listing & addition                                                             |
| `/api/projects/:id/members/:userId`                    | PATCH/DELETE     | Project member role update & removal                                                              |
| `/api/projects/:id/environments`                       | GET/POST         | Environment listing & atomic creation                                                             |
| `/api/projects/:id/environments/:envId`                | GET/PATCH/DELETE | Environment detail, update, and atomic deletion (including linked resource)                       |
| `/api/projects/:id/environments/:envId/secrets`        | GET/PUT          | Metadata-only secret listing (`GET`, zero decryption, `private, no-store`) & batch upsert (`PUT`) |
| `/api/projects/:id/environments/:envId/secrets/reveal` | POST             | Authenticated direct or grant-gated secret value reveal (opt-in `202` approval)                   |
| `/api/resources`                                       | GET/POST         | Resource discovery & standalone resource creation                                                 |
| `/api/resources/:id`                                   | GET/PATCH/DELETE | Resource detail, policy update, and recent-auth-gated standalone deletion                         |
| `/api/resources/:id/guardians`                         | GET/POST         | Owner full Guardian roster / Guardian self context & Guardian assignment                          |
| `/api/resources/:id/guardians/:discordUserId`          | DELETE           | Remove explicit Guardian assignment                                                               |
| `/api/resources/:id/credentials`                       | GET/POST/DELETE  | Resource credential lifecycle management (recent-auth gated for web)                              |
| `/api/resources/:id/callbacks`                         | GET/POST/DELETE  | Registered callback destination management                                                        |
| `/api/resources/:id/2fa`                               | GET              | Linked TOTP metadata or existence DTO (Owner includes `delegationEnvelope`)                       |
| `/api/totp`                                            | GET/POST         | Actor-owned personal TOTP account listing & creation (metadata only)                              |
| `/api/totp/:id`                                        | GET/PATCH/DELETE | Personal TOTP metadata read, update, and deletion                                                 |
| `/api/audit`                                           | GET              | Scoped audit explorer (`own` / `project` / `resource`, redacted & paged)                          |
| `/api/projects/:id/audit`                              | GET              | Project-scoped audit log (`FULL` / `OPERATIONAL` / `OWN` projection)                              |
| `/api/resources/:id/audit`                             | GET              | Resource-scoped audit log (`FULL` / `QUEUE` / `OWN` projection)                                   |
| `/api/audit/export`                                    | POST             | Scoped audit export (`json` / `ndjson`, requires `audit.export` + read)                           |
| `/api/requests`                                        | GET/POST         | List or create approval requests                                                                  |
| `/api/requests/:id`                                    | GET              | Check request status                                                                              |
| `/api/requests/:id/stream`                             | GET              | Single-request SSE approval status stream                                                         |
| `/api/approvals/stream`                                | GET              | Multiplexed SSE approval stream for web dashboard                                                 |

---

## Documentation

- [Main Project README](../../README.md)
- [Pawthy CLI](../pawthy/README.md)
- [2FA Guide](../../docs/purrmission-2fa.md)
- [Deployment Guide](../../DEPLOY.md)
