# Purrmission Codex Guide

This file adds a Codex-native entrypoint for the repository. The older `.agents/rules/*.md` files remain in place for the Antigravity-era workflow and are still useful reference material. Prefer the current source tree if any older note has drifted.

## What lives here

- `apps/purrmission-bot`: the Discord bot and Fastify API.
- `apps/pawthy`: the Pawthy CLI for credential sync.
- `prisma/schema.prisma`: source of truth for persisted models.
- `scripts/`: operational scripts, review tooling, and MCP helpers.

## Core commands

- `nvm use`
- `corepack enable`
- `pnpm install`
- `pnpm dev`
- `pnpm build`
- `pnpm lint`
- `pnpm format`
- `pnpm test`
- `pnpm prisma:generate`
- `pnpm prisma:deploy`
- `pnpm prisma:studio`
- `pnpm discord:deploy-commands`

## Working agreements

- Use `pnpm` and the Node version from `.nvmrc`.
- This repo uses TypeScript strict mode and ES modules. Keep `.js` file extensions in TypeScript imports.
- Avoid `any` unless there is a short, explicit justification.
- Prefer the existing layering:
  - domain logic in `apps/purrmission-bot/src/domain`
  - Discord handlers in `apps/purrmission-bot/src/discord`
  - HTTP handlers in `apps/purrmission-bot/src/http`
  - Prisma-backed persistence in `apps/purrmission-bot/src/domain/repositories.ts`
- Use Zod for input validation and the shared logger in the bot app instead of ad-hoc `console.log`.
- Do not add new npm dependencies without user approval.
- Update README/docs when behavior or workflows change.

## Environment and secrets

- The repo-root `.env` is the canonical local environment file.
- `apps/purrmission-bot/src/config/env.ts` will search upward for the root `.env` during development.
- Keep database files under a `data/` directory when using SQLite.
- `.pawthyrc` is meant to be committed.
- `.pawthy/`, `.codex/`, and `mcp.local.json` are local-only and must stay uncommitted.

## Testing and review

- `pnpm test` runs the app tests plus the ops test suite.
- For targeted runs:
  - `pnpm --filter @purrfecthq/purrmission-bot test`
  - `pnpm --filter @psl-oss/pawthy test`
  - `pnpm dev:ops:test`
- When the user asks to address PR review feedback, use `node scripts/gh-pr-review-comments.cjs` and write exported feedback files outside the repo.

## Codex and MCP

- Codex project instructions are layered from this file and any nested `AGENTS.md` files.
- Project-scoped Codex MCP config is generated into `.codex/config.toml` by `pnpm mcp:sync`.
- `pnpm mcp:sync` also keeps the repo trusted in `~/.codex/config.toml` so Codex is allowed to load the generated project config.
- `pnpm mcp:sync` resolves `mcp.json`, optional `mcp.local.json`, and the repo-root `.env` into Codex's native `command` / `args` / `cwd` / `env` config format.
- `scripts/sync-mcp.cjs` remains the sync path for Claude Desktop, VS Code, and Antigravity-style configs.

<!-- Added by AGYIS-HARNESS -->

<!-- SPDX-License-Identifier: MIT -->

> Inherits universal invariants PSL-INV-001 through PSL-INV-008 from the active global Agyis plugin rules.

## Explicit Project Command Dictionary

_Explicit CLI palettes yield 10x lower human intervention rates:_

```bash
# ◆ Project Verification & Native Toolchain
pnpm test                                      # Run complete project test suite
pnpm build                                     # Build project artifacts
pnpm lint                                      # Code quality & linting checks
pnpm dev                                       # Start local development server
pnpm format                                    # Code style & formatting
pnpm lint:fix                                  # Execute lint:fix
pnpm format:check                              # Execute format:check
pnpm dev:purrmission                           # Execute dev:purrmission
pnpm discord:deploy-commands                   # Execute discord:deploy-commands
pnpm prod:purrmission                          # Execute prod:purrmission
pnpm prisma:generate                           # Execute prisma:generate
pnpm prisma:deploy                             # Execute prisma:deploy
pnpm prisma:migrate:dev                        # Execute prisma:migrate:dev
pnpm prisma:studio                             # Execute prisma:studio
pnpm prisma:format                             # Execute prisma:format
pnpm build:scripts                             # Execute build:scripts
pnpm dev:ops:backup                            # Execute dev:ops:backup
pnpm dev:ops:rotate-keys                       # Execute dev:ops:rotate-keys
pnpm dev:ops:encrypt-totp                      # Execute dev:ops:encrypt-totp
pnpm dev:ops:test                              # Execute dev:ops:test
pnpm prod:ops:backup                           # Execute prod:ops:backup
pnpm prod:ops:rotate-keys                      # Execute prod:ops:rotate-keys
pnpm prod:ops:encrypt-totp                     # Execute prod:ops:encrypt-totp
pnpm mcp:sync                                  # Execute mcp:sync

# ◆ Project Verification & Agyis Quality Gates
agyis test --diff                              # Run fast targeted tests for uncommitted changes
agyis test --full                              # Run complete project verification suite

# ◆ Environment Diagnostics, Auto-Healing & Hygiene
agyis doctor                                   # Audit 3-tier runtime matrix, hooks & DB port collisions
agyis status                                   # Print harness health, active hooks, horizon & telemetry
agyis clean                                    # Clean stale checkpoints, dead worktrees & scratchpads

# ◆ Skills, Rules, Role Playbooks & Cockpit Routing
agyis skills                                   # List installed modular skills & stack triggers
agyis rules --lint                             # Lint workspace skills and rules for echoes
agyis agents                                   # List 9 1x-quota role playbooks (0 custom .md agents)
agyis agents prompt <role>                     # Print [AGYIS-ROLE: <role>] Turn-0 prompt for built-in self/research
agyis subagents --liveness                     # Inspect active subagents & heartbeat liveness
agyis cockpit status                           # Print flight deck status, runway tokens & git state
agyis router <workflow>                        # Display dynamic subagent router briefing & payload
agyis checkpoint status                        # Check pre-compaction state capture & horizon status
agyis crosstalk status                         # Check inbound crosstalk baton, active hops & surface
agyis crosstalk list                           # List Desktop & CLI peer conversations across projects

# ◆ Remote Operations & Empirical Telemetry
agyis remote exec <target> "<cmd>"             # Multiplexed SSH with login-shell promotion
agyis remote script <target> <file>            # Stdin script streaming (zero disk footprint)
agyis remote triage <target>                   # Compact (<2KB) multi-component health report
agyis sync                                     # Bi-directional telemetry synchronization
```

<!-- End AGYIS-HARNESS -->

## 2. Mandatory Project-Native Automated Verification Contract

1. **Mandatory Automated Verification**:
   - Never declare a task "complete", "fixed", or "verified" without executing the active project's native test runner (e.g. `pnpm test`, `pytest`, `cargo test`, `go test`) and asserting exit code 0.
2. **Sub-Second to Fast Benchmark Invariant**:
   - Unit and integration tests must run as fast and hermetically as possible. Avoid slow network calls, unbounded sleeps, or unneeded whole-filesystem sweeps in verification loops.
3. **Hermetic Isolation**:
   - Tests must never access untracked external services without hermetic mocks or local temporary environments. All state-persisting operations should use temporary directories.

## 7. The 5 Ground Rules

1. **Rule 1 (Zero Error Swallowing)**: Never hide or swallow errors. Zero bare `except:`, no unhandled pipe errors (`set -euo pipefail`).
2. **Rule 2 (No Product Homework in Tests)**: Never redefine product logic or duplicate production calculations in test asserts.
3. **Rule 3 (Complete Deliveries)**: Deliver complete packages (code + types + tests + docs). No partial drafts or broken stubs.
4. **Rule 4 (Zero Verification Homework)**: Self-verify all changes using the project's native test runner before declaring completion.
5. **Rule 5 (Stop & Inquire)**: Stop and ask the operator if an unforeseen blocker, architectural conflict, or ambiguity arises.
