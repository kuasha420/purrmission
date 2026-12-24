# Pawthy CLI Setup

This guide describes how to install and use the `pawthy` CLI tool for Credential Sync operations.

## Quick Start (npx)

The easiest way to run `pawthy` (especially for CI/CD or one-off tasks) is using `npx`. No installation required!

```bash
# Check version
npx @psl-oss/pawthy --version

# Log in (set PAWTHY_API_URL to target a custom Purrmission server)
PAWTHY_API_URL="https://purrmission.example.com" npx @psl-oss/pawthy login

# Inspect current session
npx @psl-oss/pawthy whoami

# List issued credentials as JSON
npx @psl-oss/pawthy tokens list --json

# Pull secrets
npx @psl-oss/pawthy pull

# Log out (clears stored token)
npx @psl-oss/pawthy logout
```

## Installation

### Global Installation

For frequent use, install globally:

```bash
npm install -g @psl-oss/pawthy
```

Then run commands directly:

```bash
pawthy push
```

### Project Installation

To pin a specific version for your project:

```bash
npm install -D @psl-oss/pawthy
```

Run via npm scripts or `npx`:

```bash
npx pawthy pull
```

## Troubleshooting

### "Package not found"

Ensure you are using the correct scope `@psl-oss`.
