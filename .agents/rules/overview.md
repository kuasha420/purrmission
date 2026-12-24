---
trigger: model_decision
---

# 📖 Project Overview & Architecture

This document provides a cohesive reference for Purrmission's technologies, project directory structure, core architectures, and development roadmap.

## 🛠️ Technology Stack

- **Runtime**: Node.js v24.12.0 (ES Modules enabled, see `.nvmrc`).
- **Package Manager**: pnpm (configured with monorepo workspaces).
- **Discord Bot**: `discord.js` v14 for slash commands and interactions.
- **API Server**: Fastify (`apps/purrmission-bot/src/http/server.ts`).
- **ORM & Database**: Prisma ORM with SQLite (supports migration to PostgreSQL).
- **2FA & Validation**: TOTP engine via `otplib`, and runtime input verification via Zod.
- **Dev Tooling**: Turborepo, `tsx` for hot-reloading, `tsx --test` native runner.

## 🗺️ Workspace Structure Map

```
purrmission/
├── apps/
│   ├── purrmission-bot/       # Main Discord bot & Fastify API server
│   │   ├── src/
│   │   │   ├── discord/       # Discord handlers, client & slash commands
│   │   │   │   └── commands/  # Slash command definitions
│   │   │   ├── domain/
│   │   │   │   ├── repositories/ # Prisma repositories per aggregate
│   │   │   │   └── services/  # Domain services (approval, callback, resource, secret, totp)
│   │   │   ├── http/
│   │   │   │   └── routes/    # Fastify route plugins
│   │   │   ├── infra/         # Prisma client, AES-256-GCM crypto, rate limiter
│   │   │   └── logging/       # Shared logger instance
│   └── pawthy/                # Pawthy CLI for credential sync
├── prisma/                    # Schema definition & SQLite migrations
├── scripts/                   # Operational and PR review scripts
```

## 🏗️ Architecture Details

### 1. TOTP & Secret Encryption

- **TOTP Engine** (`totp.ts`): Parses OTPauth URIs, sanitizes secrets, and generates/validates codes using `otplib`.
- **Secret Encryption**: Sensitive credentials (e.g. `secret` in `TOTPAccount` and `value` in `ResourceField`) are encrypted at rest using AES-256-GCM.
- **Repository**: `PrismaTOTPRepository` handles SQLite storage.

### 2. Approval Request System

- **Models**:
  - **Resource**: Gated credentials or actions requiring authorization.
  - **Guardian**: Users who vote on requests (`OWNER` or `GUARDIAN`).
  - **ApprovalRequest**: Tracks approval status (`PENDING`, `APPROVED`, `DENIED`, `EXPIRED`, `CANCELLED`).
- **Modes**: Uses `ONE_OF_N` approval mode.

### 3. Projects & Environments Scoping

- **Project**: Represents a security workspace owned by a Discord user.
- **ProjectMember**: Tracks access roles (`READER`, `WRITER`) for team members.
- **Environment**: Scopes credentials/resources to specific deployment targets (e.g., dev, prod) via slug mappings.

### 4. Device Flow & API Auth

- **AuthSession**: Manages device code authentication sessions (`deviceCode`, `userCode`, status checking).
- **Credential**: Stores scoped, expiring credentials (`RESOURCE_API_KEY`, `PAWTHY_TOKEN`, `SERVICE_CREDENTIAL`) as purpose-separated HMAC digests with key-ring rotation.
- **Fastify API Server**: Enforces Bearer token validation matching active, non-revoked, non-expired `Credential` records.

---

## 🗺️ Roadmap & Priorities

- [x] Prisma SQLite DB schema and migrations.
- [x] Secret encryption (AES-256-GCM) at rest.
- [x] TOTP generator, validator, and rate limiting.
- [x] Discord command registration and base flow.
- [x] Native test suite (`node:test`) integration.
- [x] Complete HTTP API endpoints implementation.
- [x] Finalize remaining guardian and project-management slash commands.
- [x] Add deployment automation (CI/CD) and integration test suites.
