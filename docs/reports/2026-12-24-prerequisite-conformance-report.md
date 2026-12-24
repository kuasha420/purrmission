# Prerequisite Conformance Report (Issue #126)

- **Candidate revision**: `7de8813733803080654d79229c27641c696267d7` (`master`, merge of PR [#168](https://github.com/kuasha420/purrmission/pull/168))
- **Review date**: `2026-12-24`
- **Runtime**: Node `v24.12.0`, pnpm `9.15.1`
- **Schema**: 22 Prisma migrations (`20251210142110_init_purrmission_domain` through `20260826000000_outbox_leases_and_callback_destinations`)
- **GitHub Actions CI**: Run [`51595761189`](https://github.com/kuasha420/purrmission/actions/runs/51595761189) (`completed` / `success`)
- **Baseline historical report**: [2026-07-26 Prerequisite Conformance Report](./2026-07-26-prerequisite-conformance-report.md) (immutable No-go record for `e4269cea4d6f`)
- **Decision**: **Go** — pre-dashboard prerequisites are complete and verified on `master` @ `7de8813733803080654d79229c27641c696267d7`, ready to **file and define** (not automatically deploy) Discord OAuth/session and Web Dashboard backend/frontend phases.
- **Production deployment constraint**: Live production schema migration and rollout remain **blocked on [#105](https://github.com/kuasha420/purrmission/issues/105)** (offsite backup mount and live upload/download/isolated-restore rehearsal).

---

## 1. Signers and Conflict-of-Interest Statement

| Role                                    | Signer                                       | Authorship Conflict-of-Interest Statement                                                                                           | Verdict                    |
| :-------------------------------------- | :------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- | :------------------------- |
| Independent Policy & Surfaces Auditor   | `auditor-policy` (read-only audit session)   | Authored zero code, tests, schemas, migrations, or docs in `#117`–`#124`, `#127`–`#130`, or `#162`–`#168`.                          | **GO** (`7de88137`)        |
| Independent Security & Evidence Auditor | `auditor-security` (read-only audit session) | Authored zero code, tests, schemas, migrations, or docs in `#117`–`#124`, `#127`–`#130`, or `#162`–`#168`.                          | **GO** (`7de88137`)        |
| Human Repository Owner / Final Approver | `@kuasha420` (required on this Go report PR) | Required reviewer/approver per the 2026-07-26 rerun addendum before merging the Go completion banner and closing `#126` and `#116`. | Pending PR review/approval |

> **Signer independence note:** Automated Codex reviews completed cleanly on PRs `#163`, `#164`, and `#165`, then encountered repository usage limits prior to re-reviewing PR `#166` and prior to reviewing PRs `#167` and `#168`. Per the `#126` 2026-07-26 rerun addendum (_"a self-assigned agent label or unreviewed PR is not independent evidence"_), explicit human operator (`@kuasha420`) review and approval on this `#126` Go documentation PR (covering `#166`–`#168` and linking both independent zero-authorship audit sign-offs) is required before merging and closing `#126` and `#116`.

---

## 2. Reproduction and Repository Gates (`7de8813733803080654d79229c27641c696267d7`)

| Gate                                          | Result   | Observed Evidence                                                                                                                                               |
| :-------------------------------------------- | :------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clean `master` sync                           | **Pass** | `master` fast-forwarded to `7de8813733803080654d79229c27641c696267d7`; empty `git status --short`; 22 Prisma migrations.                                        |
| GitHub Actions `CI` (`master`)                | **Pass** | Run [`51595761189`](https://github.com/kuasha420/purrmission/actions/runs/51595761189) — `completed` / `success`.                                               |
| `pnpm prisma:generate`                        | **Pass** | Exit `0`.                                                                                                                                                       |
| `pnpm exec prisma validate`                   | **Pass** | Exit `0` (22 migrations valid).                                                                                                                                 |
| `pnpm format:check`                           | **Pass** | Exit `0`.                                                                                                                                                       |
| `pnpm exec eslint . --max-warnings=0`         | **Pass** | Exit `0` (0 errors, 0 warnings).                                                                                                                                |
| `pnpm build`                                  | **Pass** | Exit `0` across all workspaces.                                                                                                                                 |
| `pnpm test`                                   | **Pass** | **622 / 622 passing** (`358` bot / `108` suites, `211` Pawthy / `39` suites, `53` ops / `8` suites; `0` failed, `0` skipped).                                   |
| `pnpm dev:ops:test`                           | **Pass** | **53 / 53 passing** (fresh DB, populated legacy rows, legacy audit v2 upgrade, 3-table & 4-table interrupted-stage resume, backup/restore, `validate-env`).     |
| Isolated offline upgrade rehearsal (`13->22`) | **Pass** | `REHEARSAL_VERDICT: PASS` (`PRAGMA integrity_check = ok`, 0 FK violations, byte-for-byte ciphertext preservation, legacy `ApiToken`/`Resource.apiKey` dropped). |

---

## 3. Remediation Progression Summary (2026-12-21 to 2026-12-24)

1. **PR `#163`** (`ca2f4bec`): Legacy 3-table recovery-stage compatibility, isolated upgrade rehearsal, and clean-`master` baseline.
2. **PR `#164`** (`06c37ac1`): Operational preflight & startup hardening (`scripts/validate-env.cjs` credential/audit/outbox/backup key rings + separation + absolute `BACKUP_OFFSITE_DIR` + production `AUDIT_RETENTION_DAYS`, `auditSecurity.ts` fail-closed production retention, boot-time `KeyManager` validation, and hermetic `pawthy` `init`/`login` tests).
3. **PR `#165`** (`bb84864c` — **Wave A**): Closed `P0-1` (TOTP delegation consent live comparison, `validateTOTPLinkEnvelope`, non-human custody check, TTL clamping, `hasLinkedTOTP`), `P1-2` (removed `SERVICE` early-return bypasses in `policy.ts`), `P1-3` (`token.manage-own`, stripped `prefix`/`digest`/`digestKeyId`, `project.view`, `request.create`, removed `context.requesterId` fallback), and `P1-9` (`WEB_SESSION` / `WEB_BEARER` principal & `'WEB'` grant family substrate).
4. **PR `#166`** (`57495df1` — **Wave B**): Closed `P1-4` (uniform `403`/`404`/`409` status semantics, external custody-owner self-unlink preserved), `P1-5` (removed `MANUAL_REQUEST` and unscoped bulk-secret grants; eliminated Discord raw-UUID and HTTP outsider/dummy-`grantId`/fake-`envId` oracles), `P1-6` (`OutboxWorker` `DELIVERED_PENDING_AUDIT` + two-phase `QUEUED -> SUCCESS/FAILURE` pre-decryption auditing across all 5 reveal paths), and `P1-7` (`CallbackDestinationService` HTTP wiring + `/verify` + standalone support, enriched Guardian DMs + `getEffectiveGuardians`, stable webhook retry `nonce`).
5. **PR `#167`** (`be3f2a47` — **Wave C**): Closed `P1-8` (authenticated subject-aware `GET /api/requests`, Bearer `POST /api/requests` + `401 AMBIGUOUS_AUTHENTICATION` + bounded `expiresInMs`, opt-in `202` on `POST .../secrets/reveal`, Pawthy `pull` alignment, and `#124` handoff §7 addendum).
6. **PR `#168`** (`7de88137` — **Final Surgical P1 Closure**): Closed `P1-NEW-1` (removed direct `SERVICE` allow on `totp.code.read` in `policy.ts` and `ResourceServiceCapabilitySchema`), `P1-NEW-2` (multi-key `SECRET_BUNDLE` support in `GET /api/requests` + lazy non-truncating projection + in-service filtering/pagination), P2-1 (`429 Too Many Requests` + `Retry-After` on approval-creation rate limit), and P2-2 (`Cache-Control: no-store` on early `POST /api/requests` errors).

---

## 4. Requirement-to-Code-to-Test Evidence Matrix

| Prerequisite-classified knowledgebase requirement                                     | Implementation                                                                                                                                  | Test / Evidence                                                                                         | Result   | Reviewer                             |
| :------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ | :------- | :----------------------------------- |
| Typed principal & exact-object capability evaluation (KB §3.3, §6.1, §10.1–§10.2)     | `domain/models.ts:680-687`, `domain/principal.ts:4-131`, `domain/policy.ts:351-822` (no `SERVICE` bypass; `WEB_SESSION`/`WEB_BEARER` modeled)   | `domain/policy.test.ts`, `domain/approval_v2.test.ts:734-826`                                           | **Pass** | `auditor-policy`                     |
| Writer / Guardian separation & canonical ownership (KB §2, §6.2–§6.4)                 | `domain/policy.ts` (centralized stale-`OWNER` mirror filtering), `discord/client.ts:183-200`, `domain/outbox_worker.ts:278-408`                 | `issue_124_conformance_gate.test.ts:364-1005`, `discord_policy_cutover.test.ts:41-87`                   | **Pass** | `auditor-policy`                     |
| Secret metadata / reveal boundary & zero decryption (KB §6.5, §6.6, §8.1/§8.4 sub.)   | `domain/metadata_queries.ts`, `domain/metadata_persistence.ts`, `domain/target_versions.ts` (no bulk `canonicalKeySet: null`), `ports_impl.ts`  | `metadata_queries.test.ts`, `metadata_persistence.test.ts`, `issue_124_conformance_gate.test.ts`        | **Pass** | `auditor-policy`, `auditor-security` |
| TOTP custody, two-stage consent & non-human delegation (KB §6.7)                      | `domain/services.ts:757-881, 2338-2530, 3057-3278`, `domain/policy.ts:559-567` (direct `SERVICE` `totp.code.read` removed), `http/server.ts`    | `domain/totp_custody.test.ts`, `domain/policy.test.ts`, `api/resource.test.ts`                          | **Pass** | `auditor-policy`, `auditor-security` |
| Credential lifecycle, HMAC rotation & `prefix` stripping (KB §6.8, §10.2, §10.10)     | `domain/auth.ts:75-81, 424-432, 491-501`, `domain/crypto.ts`, `http/server.ts:846-865`, `index.ts:37-45` (no plaintext `Resource.apiKey`)       | `domain/auth.test.ts`, `domain/credential_hardening.test.ts`, `api/project.test.ts`, `resource.test.ts` | **Pass** | `auditor-policy`, `auditor-security` |
| Approval Request V2, one-time grants & `SECRET_BUNDLE` listing (KB §6.6, §6.9, §10.5) | `domain/services.ts:163-372, 757-881, 1370-1393`, `domain/metadata_queries.ts:152-160, 871-943, 1264-1318`, `http/server.ts:192-406, 1246-1345` | `domain/approval_v2.test.ts`, `api/http_policy_cutover.test.ts`, `issue_124_conformance_gate.test.ts`   | **Pass** | `auditor-policy`, `auditor-security` |
| Durable Audit V2, redaction, retention & export co-req (KB §9.1–§9.3)                 | `domain/audit.ts:86-249, 487-656`, `logging/logger.ts:16-92`, `config/auditSecurity.ts:39-44`, `domain/policy.ts:797-822`                       | `config/auditSecurity.test.ts`, `domain/audit_event_coverage.test.ts`, `logging/logger.test.ts`         | **Pass** | `auditor-security`                   |
| Pre-decryption two-phase reveal auditing (KB §9.3)                                    | `ports_impl.ts:592-647`, `services.ts:3057-3092, 3146-3181, 3244-3278, 3530-3560` (`QUEUED -> SUCCESS/FAILURE` on all 5 reveal paths)           | `domain/totp_custody.test.ts`, `issue_124_conformance_gate.test.ts`                                     | **Pass** | `auditor-security`                   |
| Outbox leases, `DELIVERED_PENDING_AUDIT`, SSRF & callbacks (KB §6.9, §9.3, §11)       | `domain/outbox_worker.ts:233-483`, `domain/webhook.ts:173-177`, `services.ts:3831-4421`, `http/server.ts:1460-1550`                             | `domain/outbox_worker.test.ts`, `domain/outbox_ssrf.test.ts`, `api/http_policy_cutover.test.ts`         | **Pass** | `auditor-policy`, `auditor-security` |
| Discord command cutover & anti-enumeration (KB §6.9, §11)                             | `discord/commands/access.ts`, `requestAccess.ts`, `resource.ts`, `resourceAutocomplete.ts`, `decision.ts`, `interactions/approvalButtons.ts`    | `requestAccess.test.ts`, `discord_policy_cutover.test.ts`                                               | **Pass** | `auditor-policy`                     |
| Fastify HTTP cutover, `403`/`404`/`409`/`429` & `no-store` (KB §7.6, §10.9, §11)      | `http/server.ts:192-406, 846-865, 1246-1345, 1460-1550`, `domain/ports_impl.ts:47-59, 457-490, 657-669`                                         | `api/http_policy_cutover.test.ts`, `api/resource.test.ts`, `issue_124_conformance_gate.test.ts`         | **Pass** | `auditor-policy`, `auditor-security` |
| Pawthy CLI cutover (`login`/`init`/`push`/`pull`/`tokens`) (KB §11)                   | `apps/pawthy/src/commands/{login,init,push,pull,tokens}.ts` (`requestApproval: true` with `--keys`, bounded polling, `0700`/`0600` storage)     | `apps/pawthy/src/commands/{login,init,push,pull,tokens}.test.ts` (`211/211`)                            | **Pass** | `auditor-policy`                     |
| Operational preflight & migrations (KB §9.1, §11)                                     | `scripts/validate-env.cjs`, `scripts/deploy-migrations.ts`, `scripts/backup-db.ts`, `prisma/migrations/*` (22 migrations)                       | `scripts/ops.test.ts`, `scripts/validate-env.test.ts`, `scripts/backup-db.test.ts` (`53/53`)            | **Pass** | `auditor-security`                   |

---

## 5. Deferred Phase Boundary Verification

| Class               | Status               | Verification on `7de88137`                                                                                                                 |
| :------------------ | :------------------- | :----------------------------------------------------------------------------------------------------------------------------------------- |
| `OAUTH_SESSION`     | **Cleanly deferred** | No `/api/auth/discord/*`, `/api/auth/session`, `/api/auth/logout`, browser cookies, or CSRF authenticators; no OAuth env vars in `env.ts`. |
| `DASHBOARD_BACKEND` | **Cleanly deferred** | Only prerequisite evaluator/metadata/versioning/DTO substrate exists (`WEB_SESSION`/`WEB_BEARER` modeled without authenticators).          |
| `DASHBOARD_UI`      | **Cleanly deferred** | `apps/` contains only `purrmission-bot` and `pawthy`; no `apps/purrmission-web`.                                                           |

---

## 6. GitHub Evidence Integrity (`#143`–`#168`, `#116`–`#130`, `#105`)

- **CI coverage**: `master` @ `7de88137` (run [`51595761189`](https://github.com/kuasha420/purrmission/actions/runs/51595761189)) and PRs `#162`–`#168` all report **`SUCCESS`** on `Lint, Format, Build & Test`. Historical PRs `#143`–`#159` merged prior to CI workflow creation in `#162`.
- **Issue lifecycle**: `#117`–`#124` and `#127`–`#130` are all `CLOSED` (`#124` re-verified and closed at `7de88137` with §9 comment [`#issuecomment-8034675219`](https://github.com/kuasha420/purrmission/issues/124#issuecomment-8034675219)). Issues `#116`, `#126`, and `#105` remain `OPEN` pending merge of this PR (with `#105` remaining open as the production deployment gate).
- **Unresolved historical review threads across `#143`–`#168`**: **16 total** (`#152`: 3, `#153`: 2, `#155`: 5, `#158`: 2, `#160`: 2, `#161`: 2; **0** unresolved on `#143`–`#151`, `#154`, `#156`, `#157`, `#159`, `#162`–`#168`). **Zero live P0/P1 defects**: 9 are fixed in current code/docs, 3 are superseded historical doc wording notes (`#152`), 1 is an immutable fail-closed published migration (`#153` `20260825000000`), and 2 are historical `#158` test-coverage notes now covered in `issue_124_conformance_gate.test.ts`.

---

## 7. Residual Non-Blocking Limitations

| Item                                                                                                    | Impact / Owner                                                                                             | Disposition                                                                                     |
| :------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| **Live offsite backup/restore rehearsal ([#105](https://github.com/kuasha420/purrmission/issues/105))** | Mandatory production deployment gate; backup/restore tooling and preflight validation are merged & tested. | Remains **OPEN**; blocks production migration/deployment (not dashboard phase definition).      |
| **Upstream transitive `pnpm audit` advisories**                                                         | 2 upstream transitive major-version advisories noted in CI hygiene history.                                | Tracked separately; do not introduce regressions or bypasses in prerequisite runtime contracts. |
| **Unused legacy helpers in `domain/services.ts`**                                                       | `findActiveApproval`, `listFields`, `getField`, `upsertField` have no production callers in any adapter.   | Non-blocking cleanup candidate; unreachable from Discord, HTTP, or Pawthy.                      |
| **Legacy denial-DM check in `discord/interactions/approvalButtons.ts`**                                 | Lines `187-199` check `isAccessRequestContext(request.context)` before optional denial DM.                 | Fail-safe (no authorization or secret-disclosure impact); non-blocking cleanup candidate.       |
| **Human operator review of `#166`–`#168` & this Go PR**                                                 | Automated Codex hit usage limits prior to re-reviewing `#166` and reviewing `#167`–`#168`.                 | Satisfied upon `@kuasha420` approval and merge of this `#126` Go report PR.                     |
| **Historical post-merge notes on `#127`, `#128`, `#130`**                                               | Closed prior to §9 comment standardization; superseded by full `#124` and `#126` clean-`master` evidence.  | Recorded honestly; no code gap.                                                                 |

---

## 8. Sign-Off

**Go at `7de8813733803080654d79229c27641c696267d7` (2026-12-24).** Once reviewed and approved by `@kuasha420` and merged to `master`, `#126` and `#116` may be closed and fresh issue definition may begin for the `OAUTH_SESSION`, `DASHBOARD_BACKEND`, and `DASHBOARD_UI` phases. Production rollout remains blocked on `#105`.
