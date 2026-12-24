# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- RBAC policy engine, explicit capability evaluation, guardian/owner reconciliation preflight (`pnpm prisma:deploy`), and `#126` conformance hardening across Discord and HTTP surfaces.
- Purpose-separated HMAC integrity rings for credentials (`CREDENTIAL_HMAC_*`), audit logs/checkpoints (`AUDIT_INTEGRITY_*`), and transactional outbox envelopes (`OUTBOX_INTEGRITY_*`).
- Encrypted offsite SQLite backup and isolated restore verification pipeline (`scripts/backup-db.ts`, `BACKUP_*` configuration).
- Periodic TTL pruning for expired `TOTPLinkConsent`/`TOTPDelegationConsent`, stale `ApprovalGrant`, and aged terminal `OutboxEvent` rows.
- SQLite index hygiene migration (`20261224163000_index_hygiene`) dropping 6 redundant single-column indexes and adding 8 targeted query/TTL indexes without table rebuilds.
- Pawthy CLI `logout`, `whoami`, `tokens list --json`, and `tokens revoke` commands, using native `fetch`.

### Changed

- Modularized backend into `domain/services/*`, `domain/repositories/*`, and `http/routes/*`.
- Upgraded test suite to run against real migrated SQLite databases (`node:test` + `tsx`).
- Upgraded `zod` to `4.x`, `prisma` / `@prisma/client` to `6.19.3` (with `deepmerge-ts@^8.0.2` override for 0 `pnpm audit` advisories), and `@types/node` to `^24.19.5`.
- Tightened tooling: `ES2024` TypeScript target/lib, ESLint errors for `no-explicit-any` and `no-non-null-assertion`, ESLint coverage for `scripts/**/*.cjs`, and `node:24-bookworm` in `distrobox.ini`.
- Synced documentation, READMEs, deployment guides, and agent rules with the current codebase.

## [0.0.1] - 2025-12-10

### Added

- Initial Purrmission 2FA MVP for Discord (`@purrfecthq/purrmission-bot`).
- `/purrmission 2fa` command group:
  - `add`: Store TOTP secrets via URI or Base32 secret.
  - `list`: View personal and shared accounts.
  - `get`: Retrieve TOTP codes via DM with autocomplete.
  - `update`: Add backup keys to accounts (owner only).
- In-memory domain repository layer (replaceable with Prisma).
- SQLite Database via Prisma ORM (`prisma/purrmission.db`).
- Basic HTTP API structure for future approval requests.
