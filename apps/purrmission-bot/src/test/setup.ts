import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Set up mock environment variables for tests if not already set
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || 'mock';
process.env.DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || 'mock';
process.env.DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || 'mock';

// Default DATABASE_URL to an isolated temp path in os.tmpdir() instead of ./data/dev.db
const defaultDbUrl = `file:${path.join(os.tmpdir(), 'purrmission-test-default.db')}`;
const dbPath = process.env.DATABASE_URL || defaultDbUrl;
const relativePath = dbPath.replace(/^file:/, '');
const absolutePath = path.resolve(relativePath);
const absoluteDir = path.dirname(absolutePath);
if (!fs.existsSync(absoluteDir)) {
  fs.mkdirSync(absoluteDir, { recursive: true });
}

process.env.DATABASE_URL = `file:${absolutePath}`;
process.env.ENCRYPTION_KEY =
  process.env.ENCRYPTION_KEY || '000102030405060708090a0b0c0d0e0f000102030405060708090a0b0c0d0e0f';
process.env.AUDIT_INTEGRITY_KEY =
  process.env.AUDIT_INTEGRITY_KEY ||
  '111102030405060708090a0b0c0d0e0f111102030405060708090a0b0c0d0e0f';
process.env.OUTBOX_INTEGRITY_KEY =
  process.env.OUTBOX_INTEGRITY_KEY ||
  '222202030405060708090a0b0c0d0e0f222202030405060708090a0b0c0d0e0f';
