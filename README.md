![Purrmission Banner](assets/banner.png)

# 🐱 Purrmission <img src="assets/logo-square.png" align="right" width="120" />

> **Discord-based multi-user approval gate** – Secure credential sync, consent-bound TOTP access, and approval workflows.

## Key Features

- **Web Dashboard (`apps/purrmission-web`)**: Same-origin React SPA served by Fastify with Discord OAuth2 sessions, live SSE approval queues, metadata-only secret browsing with explicit reveals, personal-custody TOTP management, and scoped audit log exploration
- **Credential Sync (Pawthy CLI)**: Securely sync environment variables between local dev and central store
- **Consent-bound 2FA / TOTP**: Personal custody with explicit, versioned Resource links
- **Approval Chains**: Guardian-based approval for protected resource access
- **Discord Integration**: Rich embeds, spoiler-protected OTPs and secrets with copy-paste blocks, live `<t:…:R>` countdowns, and interactive approval cards in DMs
- **HTTP API**: RESTful endpoints for external service integrations
- **Persistent Storage**: Prisma ORM with SQLite (migratable to PostgreSQL)
- **At-Rest Encryption**: AES-256-GCM encryption for secrets and TOTP credentials

---

## Quick Start

### For Developers (Credential Sync)

Use the **Pawthy CLI** to sync secrets with your team:

```bash
# Install CLI
npm install -g @psl-oss/pawthy

# Authenticate via Discord
pawthy login

# Link to your project
pawthy init

# Pull secrets (may require guardian approval)
pawthy pull
```

See [Pawthy CLI Documentation](apps/pawthy/README.md) for full usage.

---

## Codex IDE

This repo now includes a Codex-native setup:

- `AGENTS.md` files give Codex project and package-specific instructions.
- `pnpm mcp:sync` generates `.codex/config.toml` for project-scoped Codex MCP wiring.
- `pnpm mcp:sync` also keeps this repo trusted in `~/.codex/config.toml` so Codex is allowed to load the generated project config.
- The generated Codex config uses Codex's native `command` / `args` / `cwd` / `env` settings, resolved from `mcp.json`, optional `mcp.local.json`, and the repo-root `.env`.

This is additive to the existing Antigravity, Claude Desktop, and VS Code flows. `mcp.json` stays the shared source of truth, and `scripts/sync-mcp.cjs` / `pnpm mcp:sync` continue to support the other MCP-aware clients.

Codex follows the same tooling convention as the other agent platforms here: run `pnpm mcp:sync`, then open or re-open the repo in Codex.

If `GITHUB_PERSONAL_ACCESS_TOKEN` is present in your local `.env`, the generated Codex config will also enable the GitHub MCP server automatically.

Optional MCP-related environment variables:

| Variable                       | Description                                                      |
| ------------------------------ | ---------------------------------------------------------------- |
| `CONTEXT7_API_KEY`             | Optional API key for Context7 MCP                                |
| `GITHUB_PERSONAL_ACCESS_TOKEN` | Optional GitHub token for enabling the GitHub MCP server locally |

To verify the setup:

```bash
pnpm mcp:sync
codex "Show which instruction files are active for this repo."
```

---

## How It Works

### Credential Sync Flow

```
┌─────────────────┐     pawthy pull      ┌──────────────────────┐
│   Developer     │ ─────────────────►   │   Purrmission Bot    │
│   (CLI)         │                      │  (Discord + Fastify) │
└─────────────────┘                      └──────────┬───────────┘
                                                    │
                                         ┌──────────▼───────────┐
                                         │  Guardian Approval?  │
                                         │   [Approve] [Deny]   │
                                         └──────────┬───────────┘
                                                    │
                                         ┌──────────▼───────────┐
                                         │   Secrets Returned   │
                                         │   → .env file        │
                                         └──────────────────────┘
```

Resource API keys and Pawthy tokens are displayed only once. Purrmission stores a
purpose-separated keyed digest, stable credential metadata, exact target binding, audience, and
scopes; it never stores the plaintext credential. Configure `CREDENTIAL_HMAC_KEYS_JSON` and
`CREDENTIAL_HMAC_ACTIVE_KEY_ID` in production. Keep prior keys in the JSON key ring during
rotation so a successful use can re-key the credential to the active key.

### Key Concepts

| Concept         | Description                                          |
| --------------- | ---------------------------------------------------- |
| **Project**     | A collection of environments (e.g., "my-app")        |
| **Environment** | A set of secrets (e.g., Production, Staging)         |
| **Resource**    | The underlying protected entity with access controls |
| **Guardian**    | Discord user who can approve/deny access requests    |
| **Owner**       | Project creator with full control                    |

---

## Discord Commands

Purrmission exposes eight top-level Discord slash commands with rich semantic embeds, spoiler-protected sensitive values (``||`inline`||`` for short values and spoilered fenced blocks with Discord's native Copy button for multi-line/long secrets and one-time API keys), live `<t:…:R>` expiry countdowns, and RBAC-safe autocomplete:

| Top-level Command        | Purpose                                                    |
| ------------------------ | ---------------------------------------------------------- |
| `/2fa`                   | Manage personal-custody TOTP accounts                      |
| `/resource`              | Register resources, manage fields, and manage linked 2FA   |
| `/guardian`              | Add, remove, and list resource guardians                   |
| `/purrmission`           | Main application subcommands (`/purrmission guardian ...`) |
| `/access`                | Request access and approve or deny requests                |
| `/auth`                  | Approve CLI login requests                                 |
| `/project`               | Manage project members                                     |
| `/check-dm-connectivity` | Verify whether the bot can send you direct messages        |

### `/2fa`

| Action        | Command                                      |
| ------------- | -------------------------------------------- |
| Add Account   | `/2fa add account:"..." mode:uri`            |
| List Accounts | `/2fa list`                                  |
| Get Code      | `/2fa get account:"..."`                     |
| Update Key    | `/2fa update account:"..." backup_key:"..."` |

### `/resource`

| Action              | Command                                                            |
| ------------------- | ------------------------------------------------------------------ |
| Register Resource   | `/resource register name:"..."`                                    |
| List Resources      | `/resource list`                                                   |
| Add Field           | `/resource fields add resource-id:<id> name:"..." value:"..."`     |
| List Fields         | `/resource fields list resource-id:<id>`                           |
| Get Field           | `/resource fields get resource-id:<id> name:"..."`                 |
| Remove Field        | `/resource fields remove resource-id:<id> name:"..."`              |
| Link Resource 2FA   | `/resource 2fa link resource-id:<id> account:<id> consent-id:<id>` |
| Unlink Resource 2FA | `/resource 2fa unlink resource-id:<id>`                            |
| Get Resource 2FA    | `/resource 2fa get resource-id:<id>`                               |

> **Prerequisite hardening:** Resource↔TOTP links require authenticated, seed-version-bound,
> one-time custody consent. Delegation consent grants no reveal authority; delegated reveal remains
> disabled until #122 supplies request-bound conditional grant issuance. `APPROVED` is decision
> state only.

### `/guardian`

| Action          | Command                                           |
| --------------- | ------------------------------------------------- |
| Add Guardian    | `/guardian add resource-id:<id> user:@someone`    |
| Remove Guardian | `/guardian remove resource-id:<id> user:@someone` |
| List Guardians  | `/guardian list resource-id:<id>`                 |

### `/access`

| Action          | Command                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------- |
| Request Access  | `/access request resource-id:<id>` (autocomplete supported for `resource-id` and `field-name`) |
| Approve Request | `/access approve request-id:<id>` (autocomplete supported for pending requests)                |
| Deny Request    | `/access deny request-id:<id>` (autocomplete supported for pending requests)                   |

### `/auth`

| Action            | Command                                |
| ----------------- | -------------------------------------- |
| Approve CLI Login | `/auth login code:XXXX-XXXX-XXXX-XXXX` |

### `/project`

| Action        | Command                                                                     |
| ------------- | --------------------------------------------------------------------------- |
| Add Member    | `/project member add project_id:<id> user:@someone [role:READER or WRITER]` |
| Remove Member | `/project member remove project_id:<id> user:@someone`                      |
| List Members  | `/project member list project_id:<id>`                                      |

### `/check-dm-connectivity`

Verifies that Discord allows the bot to send you direct messages (useful before approving requests or fetching TOTP codes).

---

## Server Setup

### Prerequisites

- Node.js v24.12.0 (use `nvm use` if you have nvm; pinned in `.nvmrc`)
- PNPM enabled (`corepack enable && corepack prepare pnpm@latest --activate`)
- A Discord bot token ([Discord Developer Portal](https://discord.com/developers/applications))

### Installation

```bash
# 1. Use the correct Node version
nvm use

# 2. Enable PNPM
corepack enable

# 3. Install dependencies
pnpm install

# 4. Configure environment
cp .env.example .env
# Edit .env with your credentials

# 5. Generate Prisma Client & deploy migrations
pnpm prisma:generate
pnpm prisma:deploy

# 6. Deploy Discord slash commands
pnpm discord:deploy-commands

# 7. Start the bot
pnpm dev:purrmission
```

Always deploy migrations through `pnpm prisma:deploy`. It runs the required Guardian/owner
reconciliation before Prisma applies the published Guardian uniqueness migration. Calling raw
`prisma migrate deploy` bypasses that safety preflight and is unsupported. A fresh empty database
is detected explicitly and skips reconciliation; an initialized database missing prerequisite
tables fails closed.

### Environment Variables

| Variable                        | Description                                                            |
| ------------------------------- | ---------------------------------------------------------------------- |
| `DISCORD_BOT_TOKEN`             | Your Discord bot token                                                 |
| `DISCORD_CLIENT_ID`             | Your Discord application client ID                                     |
| `DISCORD_GUILD_ID`              | Guild ID for development (commands deploy here)                        |
| `APP_PORT`                      | HTTP server port (default: `3000`)                                     |
| `DATABASE_URL`                  | Database URL (e.g., `file:../data/prod.db`, resolved from `prisma/`)   |
| `ENCRYPTION_KEY`                | **Required** - 32-byte hex for at-rest encryption                      |
| `CREDENTIAL_HMAC_KEYS_JSON`     | **Required in prod** - JSON key ring for credential digests            |
| `CREDENTIAL_HMAC_ACTIVE_KEY_ID` | **Required in prod** - active key ID in `CREDENTIAL_HMAC_KEYS_JSON`    |
| `AUDIT_INTEGRITY_KEY`           | **Required** - purpose-specific 32-byte hex audit HMAC key             |
| `AUDIT_INTEGRITY_KEY_ID`        | Rotatable audit HMAC key identifier (default `audit-v1`)               |
| `AUDIT_INTEGRITY_KEYS_JSON`     | Historical audit keys as `{"key-id":"64-char-hex"}`                    |
| `OUTBOX_INTEGRITY_KEY`          | **Required** - distinct 32-byte hex outbox HMAC key                    |
| `OUTBOX_INTEGRITY_KEY_ID`       | Rotatable outbox HMAC key identifier (default `outbox-v1`)             |
| `OUTBOX_INTEGRITY_KEYS_JSON`    | Historical outbox keys as `{"key-id":"64-char-hex"}`                   |
| `AUDIT_RETENTION_DAYS`          | Audit retention cutoff in days (default `365`)                         |
| `AUDIT_CHECKPOINT_INTERVAL`     | Integrity checkpoint cadence in events (default `1000`)                |
| `BACKUP_OFFSITE_DIR`            | **Required in prod** - absolute separately mounted offsite backup path |
| `BACKUP_ACTIVE_KEY_ID`          | **Required in prod** - active key ID in `BACKUP_ENCRYPTION_KEYS_JSON`  |
| `BACKUP_ENCRYPTION_KEYS_JSON`   | **Required in prod** - dedicated backup AES-256-GCM key ring JSON      |
| `BACKUP_RETENTION_DAYS`         | **Required in prod** - offsite backup retention window in days         |
| `BACKUP_MIN_RECOVERY_COPIES`    | **Required in prod** - minimum verified copies kept during retention   |
| `BACKUP_MAX_AGE_MINUTES`        | Maximum allowed backup age during restore verification (default `30`)  |
| `BACKUP_MAX_DATABASE_BYTES`     | **Required in prod** - max SQLite snapshot size in bytes               |
| `EXTERNAL_API_URL`              | Public API URL (e.g., `https://purrmission.example.com`)               |
| `CONTEXT7_API_KEY`              | Optional - API key for Context7 MCP                                    |
| `GITHUB_PERSONAL_ACCESS_TOKEN`  | Optional - token for GitHub MCP tooling                                |

When rotating either integrity key, change the active key and ID together and retain every prior
ID/key pair in the corresponding `*_KEYS_JSON` object. Audit keys must remain available while rows
signed by them are retained; outbox keys must remain available until all envelopes signed by them
reach a terminal state.

Generate an encryption key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## HTTP API

### Health Check

```bash
curl https://your-server.com/health
```

### Request Approval (External Service)

```bash
curl -X POST https://your-server.com/api/requests \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "resourceId": "YOUR_RESOURCE_ID",
    "action": "secret.value.read",
    "targetKey": "EXAMPLE_SECRET",
    "reason": "Local development access"
  }'
```

### Check Request Status

```bash
curl https://your-server.com/api/requests/{requestId}
```

---

## Development

### Project Structure

```
purrmission/
├── apps/
│   ├── purrmission-bot/     # Discord bot + HTTP API
│   │   ├── src/
│   │   │   ├── domain/      # Business logic & models
│   │   │   ├── discord/     # Commands & interactions
│   │   │   └── http/        # Fastify API server
│   │   └── package.json
│   └── pawthy/              # CLI tool
│       ├── src/             # Command implementations
│       └── package.json
├── prisma/                  # Database schema & migrations
├── package.json             # Workspace root
└── README.md
```

### Scripts

| Command                        | Description                                         |
| ------------------------------ | --------------------------------------------------- |
| `pnpm dev:purrmission`         | Start bot in development mode                       |
| `pnpm build`                   | Build all packages                                  |
| `pnpm test`                    | Run tests                                           |
| `pnpm lint`                    | Run ESLint                                          |
| `pnpm format`                  | Format code with Prettier                           |
| `pnpm discord:deploy-commands` | Register slash commands                             |
| `pnpm prisma:generate`         | Generate Prisma Client                              |
| `pnpm prisma:deploy`           | Reconcile RBAC data, then apply database migrations |
| `pnpm prisma:studio`           | Open Prisma Studio                                  |

---

## Deployment

For production deployment instructions, see the [Deployment Guide](DEPLOY.md).

---

## Sponsorship & Licensing

This project is classified under the **Purrfect Universe Licensing Directive** as:

**🟧 Company-Supported Personal IP (CSP-IP)**  
A category for employee-created projects that are:

- Built by the employee as their personal intellectual property
- Actively supported by **Purrfect Software Limited**
- Strategically aligned with the **Purrfect Universe** ecosystem

Under this classification:

- **Primary Author:** Project Contributors
- **Support:** **Purrfect Software Limited** — Engineering, DevOps & Infrastructure
- **Usage Rights:** Community-friendly, zero-penalty experimentation encouraged

---

## Further Reading

- [Pawthy CLI Documentation](apps/pawthy/README.md)
- [Deployment Guide](DEPLOY.md)
- [2FA Guide](docs/purrmission-2fa.md)

---

## License

MIT

### 🛡️ ICARO-42/B ORDINANCE — COMPLIANCE NOTICE

This project is distributed under the MIT License — designed for maximum freedom and interoperability.

Under the Interstellar Code Appropriation & Redistribution Ordinance (ICARO-42/B),
reuse, modification, and redistribution are fully permitted.

---

Built with 🐱 by the Purrmission team
