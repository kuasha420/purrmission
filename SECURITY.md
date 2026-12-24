# Security Design & Standards

This document outlines the security architecture and standards for the Purrmission project.

## Encryption Standards

Purrmission uses **AES-256-GCM** for authenticated encryption of sensitive data at rest.

- **Algorithm**: `aes-256-gcm`
- **Key Derivation**: Keys are expected to be 32-byte (256-bit) cryptographically secure random values, provided as 64-character hexadecimal strings.
- **Ciphertext Format (v1)**: `v1:base64(iv):base64(authTag):base64(ciphertext)`
- **Legacy Support**: The system recognizes and can decrypt the older `base64(iv):base64(authTag):base64(ciphertext)` format without the version prefix.

### Key Management & Purpose-Separated Key Rings

- **At-Rest Data Encryption**: `ENCRYPTION_KEY` (32-byte hex) encrypts TOTP secrets, resource fields, and callback destination secrets using AES-256-GCM. Loss of `ENCRYPTION_KEY` results in permanent loss of access to encrypted secrets. Rotate via `scripts/rotate-keys.ts` (`pnpm prod:ops:rotate-keys`).
- **Credential Digest HMAC Ring**: `CREDENTIAL_HMAC_KEYS_JSON` and `CREDENTIAL_HMAC_ACTIVE_KEY_ID` compute keyed digests for API keys and Pawthy tokens so plaintext credentials are never persisted. Retain prior keys in the ring during rotation so successful uses can re-key smoothly.
- **Audit Integrity HMAC Ring**: `AUDIT_INTEGRITY_KEY`, `AUDIT_INTEGRITY_KEY_ID`, and `AUDIT_INTEGRITY_KEYS_JSON` sign `AuditLog` entries and periodic `AuditCheckpoint` records for tamper detection. Retain prior keys while rows signed by them remain within `AUDIT_RETENTION_DAYS`.
- **Outbox Integrity HMAC Ring**: `OUTBOX_INTEGRITY_KEY`, `OUTBOX_INTEGRITY_KEY_ID`, and `OUTBOX_INTEGRITY_KEYS_JSON` sign transactional `OutboxEvent` envelopes with a key strictly separate from `AUDIT_INTEGRITY_KEY`. Retain prior keys until all envelopes signed by them reach a terminal state.
- **Encrypted Offsite Backup Ring**: `BACKUP_ENCRYPTION_KEYS_JSON` and `BACKUP_ACTIVE_KEY_ID` encrypt `.purrbackup` SQLite snapshot packages stored in `BACKUP_OFFSITE_DIR` (a separately mounted absolute path outside the deployment root). Backup keys must never reuse `ENCRYPTION_KEY` or any audit/outbox integrity key.

## Threat Model

### Mitigated Threats

1. **Database Leak**: If the SQLite database is leaked, sensitive values (TOTP secrets, API keys) remain protected by AES-256-GCM encryption.
2. **Access Token Spam**: Rate limiting prevents brute-forcing of TOTP codes or field values via Discord commands.
3. **Misconfiguration**: The application fails to start if the `ENCRYPTION_KEY` is missing or invalid, preventing "silent failures" where data is written unencrypted.
4. **Malformatted Secrets**: TOTP secrets are automatically sanitized (whitespace removal) upon entry to prevent copy-paste errors from causing generation failures.

### Operational Guardrails

- **Audit Logging**: All sensitive access is logged to the `AuditLog` table, providing a trail for forensic analysis.
- **Atomic Rotation**: The key rotation tool performs a backup before writing and verifies every record immediately after update.

## Best Practices for Operators

- **Encrypted Offsite Backups**: Never copy raw unencrypted `.db` files to shared storage. Use `pnpm prod:ops:backup` (`scripts/backup-db.ts`) to create AES-256-GCM encrypted `.purrbackup` packages in `BACKUP_OFFSITE_DIR`, verify isolated restores automatically, and enforce retention with `BACKUP_RETENTION_DAYS` and `BACKUP_MIN_RECOVERY_COPIES`. Back up `.env` / key rings separately in a secret manager. See [docs/operations/verified-backup-restore.md](docs/operations/verified-backup-restore.md).
- **Least Privilege**: Only authorized users should have access to the server environment where the encryption key is stored.
- **Rate Limits**: The bot implements default rate limits (e.g., 10 per minute for sensitive code retrieval). Monitor audit logs for `*_THROTTLED` events as an indicator of potential abuse.
