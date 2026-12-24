const fs = require('fs');
const path = require('path');
// 1. Identify Environment File
const envPath = process.env.ENV_PATH_OVERRIDE || path.resolve(process.cwd(), '.env');
if (!fs.existsSync(envPath)) {
  console.error(`❌ CRITICAL: .env file missing at ${envPath}`);
  process.exit(1);
}

const dotenv = require('dotenv');
const { z } = require('zod');

// 2. Load Environment
const result = dotenv.config({ path: envPath });
if (result.error) {
  console.error('❌ CRITICAL: Failed to parse .env file. Ensure it is valid key=value format.');
  process.exit(1);
}

// 3. Define Requirements using Zod
const hex64Regex = /^[0-9a-fA-F]{64}$/;
const keyIdRegex = /^[A-Za-z0-9._:-]{1,64}$/;
const backupKeyIdRegex = /^[A-Za-z0-9._-]{1,64}$/;

const isProduction = process.env.NODE_ENV === 'production';

function parseJsonObject(raw, label, ctx, issuePath) {
  const pathOption = issuePath ? { path: issuePath } : {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    ctx.addIssue({
      code: 'custom',
      ...pathOption,
      message: `${label} must be valid JSON`,
    });
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    ctx.addIssue({
      code: 'custom',
      ...pathOption,
      message: `${label} must be a JSON object keyed by stable key ID`,
    });
    return null;
  }
  return parsed;
}

const optionalHexKeySchema = (label) =>
  z
    .string()
    .optional()
    .superRefine((val, ctx) => {
      if (val === undefined || val === '') return;
      if (!hex64Regex.test(val)) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} must be a 64-character hexadecimal string`,
        });
      }
    });

const optionalHexKeyRingSchema = (label) =>
  z
    .string()
    .optional()
    .superRefine((val, ctx) => {
      if (val === undefined || val === '') return;
      const parsed = parseJsonObject(val, label, ctx);
      if (!parsed) return;
      for (const [id, secret] of Object.entries(parsed)) {
        if (!keyIdRegex.test(id)) {
          ctx.addIssue({
            code: 'custom',
            message: `${label} contains invalid key ID "${id}"`,
          });
        }
        if (typeof secret !== 'string' || !hex64Regex.test(secret)) {
          ctx.addIssue({
            code: 'custom',
            message: `${label}["${id}"] must be a 64-character hexadecimal string`,
          });
        }
      }
    });

const envSchema = z
  .object({
    DISCORD_BOT_TOKEN: z
      .string({ error: 'DISCORD_BOT_TOKEN is required' })
      .min(1, 'DISCORD_BOT_TOKEN is required'),
    DISCORD_CLIENT_ID: z
      .string({ error: 'DISCORD_CLIENT_ID is required' })
      .min(1, 'DISCORD_CLIENT_ID is required'),
    DISCORD_GUILD_ID: z
      .string({ error: 'DISCORD_GUILD_ID is required' })
      .min(1, 'DISCORD_GUILD_ID is required'),
    ENCRYPTION_KEY: z
      .string({ error: 'ENCRYPTION_KEY is required' })
      .regex(hex64Regex, 'ENCRYPTION_KEY must be a 64-character hexadecimal string'),
    ENCRYPTION_KEY_OLD: z.string().optional(),
    ENCRYPTION_KEY_NEW: z.string().optional(),
    DATABASE_URL: z
      .string({ error: 'DATABASE_URL is required' })
      .min(1, 'DATABASE_URL is required'),
    APP_PORT: z.coerce.number().optional().default(3000),
    EXTERNAL_API_URL: z.string().optional(),
    CREDENTIAL_HMAC_KEYS_JSON: z.string().optional(),
    CREDENTIAL_HMAC_ACTIVE_KEY_ID: z.string().optional(),
    CREDENTIAL_HMAC_KEYS: z.string().optional(),
    AUDIT_INTEGRITY_KEY: optionalHexKeySchema('AUDIT_INTEGRITY_KEY'),
    AUDIT_INTEGRITY_KEYS_JSON: optionalHexKeyRingSchema('AUDIT_INTEGRITY_KEYS_JSON'),
    OUTBOX_INTEGRITY_KEY: optionalHexKeySchema('OUTBOX_INTEGRITY_KEY'),
    OUTBOX_INTEGRITY_KEYS_JSON: optionalHexKeyRingSchema('OUTBOX_INTEGRITY_KEYS_JSON'),
    AUDIT_RETENTION_DAYS: z.string().optional(),
    AUDIT_CHECKPOINT_INTERVAL: z.string().optional(),
    BACKUP_ENCRYPTION_KEYS_JSON: z.string().optional(),
    BACKUP_ACTIVE_KEY_ID: z.string().optional(),
    BACKUP_OFFSITE_DIR: z.string().optional(),
    BACKUP_RETENTION_DAYS: z.string().optional(),
    BACKUP_MIN_RECOVERY_COPIES: z.string().optional(),
    BACKUP_MAX_AGE_MINUTES: z.string().optional(),
    BACKUP_MAX_DATABASE_BYTES: z.string().optional(),
    DISCORD_CLIENT_SECRET: z.string().optional(),
    DISCORD_OAUTH_REDIRECT_URI: z.string().optional(),
    PURRMISSION_WEB_ORIGIN: z.string().optional(),
    WEB_SESSION_IDLE_TTL_SECONDS: z.string().optional(),
    WEB_SESSION_ABSOLUTE_TTL_SECONDS: z.string().optional(),
    WEB_OAUTH_ATTEMPT_TTL_SECONDS: z.string().optional(),
    WEB_SESSION_DIGEST_KEY: optionalHexKeySchema('WEB_SESSION_DIGEST_KEY'),
    WEB_SESSION_DIGEST_KEY_ID: z.string().optional(),
    WEB_SESSION_DIGEST_KEYS_JSON: optionalHexKeyRingSchema('WEB_SESSION_DIGEST_KEYS_JSON'),
    WEB_OAUTH_ATTEMPT_KEY: optionalHexKeySchema('WEB_OAUTH_ATTEMPT_KEY'),
    WEB_OAUTH_ATTEMPT_KEY_ID: z.string().optional(),
    WEB_OAUTH_ATTEMPT_KEYS_JSON: optionalHexKeyRingSchema('WEB_OAUTH_ATTEMPT_KEYS_JSON'),
    WEB_CSRF_HMAC_KEY: optionalHexKeySchema('WEB_CSRF_HMAC_KEY'),
    WEB_CSRF_HMAC_KEY_ID: z.string().optional(),
    WEB_CSRF_HMAC_KEYS_JSON: optionalHexKeyRingSchema('WEB_CSRF_HMAC_KEYS_JSON'),
  })
  .superRefine((data, ctx) => {
    const validateBoundedInt = (raw, field, min, max) => {
      if (raw === undefined || raw.trim() === '') return;
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} must be an integer between ${min} and ${max}`,
        });
      }
    };

    // EXTERNAL_API_URL validation (optional; must be valid http/https URL when set)
    if (data.EXTERNAL_API_URL !== undefined && data.EXTERNAL_API_URL.trim() !== '') {
      try {
        const parsedUrl = new URL(data.EXTERNAL_API_URL.trim());
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          ctx.addIssue({
            code: 'custom',
            path: ['EXTERNAL_API_URL'],
            message: 'EXTERNAL_API_URL must use http: or https: protocol',
          });
        }
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['EXTERNAL_API_URL'],
          message: 'EXTERNAL_API_URL must be a valid URL',
        });
      }
    }

    // Legacy CREDENTIAL_HMAC_KEYS validation when present
    if (data.CREDENTIAL_HMAC_KEYS !== undefined && data.CREDENTIAL_HMAC_KEYS !== '') {
      const legacyEntries = data.CREDENTIAL_HMAC_KEYS.split(',')
        .map((secret) => secret.trim())
        .filter(Boolean);
      if (legacyEntries.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['CREDENTIAL_HMAC_KEYS'],
          message: 'CREDENTIAL_HMAC_KEYS must contain at least one non-empty secret',
        });
      } else if (legacyEntries.some((secret) => Buffer.byteLength(secret, 'utf8') < 32)) {
        ctx.addIssue({
          code: 'custom',
          path: ['CREDENTIAL_HMAC_KEYS'],
          message: 'CREDENTIAL_HMAC_KEYS entries must each be at least 32 bytes',
        });
      }
    }

    // Credential HMAC key ring validation
    if (data.CREDENTIAL_HMAC_KEYS_JSON && data.CREDENTIAL_HMAC_KEYS_JSON.trim() !== '') {
      const parsed = parseJsonObject(
        data.CREDENTIAL_HMAC_KEYS_JSON,
        'CREDENTIAL_HMAC_KEYS_JSON',
        ctx,
        ['CREDENTIAL_HMAC_KEYS_JSON']
      );
      if (parsed) {
        const entries = Object.entries(parsed);
        if (entries.length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['CREDENTIAL_HMAC_KEYS_JSON'],
            message: 'CREDENTIAL_HMAC_KEYS_JSON must contain at least one key',
          });
        }
        for (const [id, secret] of entries) {
          if (!id || typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
            ctx.addIssue({
              code: 'custom',
              path: ['CREDENTIAL_HMAC_KEYS_JSON'],
              message:
                'CREDENTIAL_HMAC_KEYS_JSON key IDs must be non-empty and secrets at least 32 bytes',
            });
          }
        }
        if (isProduction && !data.CREDENTIAL_HMAC_ACTIVE_KEY_ID) {
          ctx.addIssue({
            code: 'custom',
            path: ['CREDENTIAL_HMAC_ACTIVE_KEY_ID'],
            message: 'CREDENTIAL_HMAC_ACTIVE_KEY_ID is required in production',
          });
        } else if (
          data.CREDENTIAL_HMAC_ACTIVE_KEY_ID &&
          !Object.prototype.hasOwnProperty.call(parsed, data.CREDENTIAL_HMAC_ACTIVE_KEY_ID)
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['CREDENTIAL_HMAC_ACTIVE_KEY_ID'],
            message: 'CREDENTIAL_HMAC_ACTIVE_KEY_ID is absent from CREDENTIAL_HMAC_KEYS_JSON',
          });
        }
      }
    } else if (isProduction) {
      ctx.addIssue({
        code: 'custom',
        path: ['CREDENTIAL_HMAC_KEYS_JSON'],
        message: 'CREDENTIAL_HMAC_KEYS_JSON is required in production',
      });
    }

    // Production-required integrity keys (validated on the object schema because Zod v4
    // short-circuits .optional() refinements when the input value is undefined).
    if (isProduction) {
      for (const field of ['AUDIT_INTEGRITY_KEY', 'OUTBOX_INTEGRITY_KEY']) {
        if (data[field] === undefined || data[field] === '') {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} is required in production and must be a 64-character hexadecimal string`,
          });
        }
      }
    }

    // Purpose separation between audit and outbox integrity keys
    if (
      data.AUDIT_INTEGRITY_KEY &&
      data.OUTBOX_INTEGRITY_KEY &&
      hex64Regex.test(data.AUDIT_INTEGRITY_KEY) &&
      hex64Regex.test(data.OUTBOX_INTEGRITY_KEY) &&
      data.AUDIT_INTEGRITY_KEY.toLowerCase() === data.OUTBOX_INTEGRITY_KEY.toLowerCase()
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['OUTBOX_INTEGRITY_KEY'],
        message: 'AUDIT_INTEGRITY_KEY and OUTBOX_INTEGRITY_KEY must be purpose-separated',
      });
    }

    // Retention days validation (required positive int in production)
    const rawRetention = data.AUDIT_RETENTION_DAYS;
    if (rawRetention === undefined || rawRetention.trim() === '') {
      if (isProduction) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUDIT_RETENTION_DAYS'],
          message: 'AUDIT_RETENTION_DAYS is required in production',
        });
      }
    } else {
      const parsedRetention = Number(rawRetention);
      if (!Number.isInteger(parsedRetention) || parsedRetention < 1 || parsedRetention > 3650) {
        ctx.addIssue({
          code: 'custom',
          path: ['AUDIT_RETENTION_DAYS'],
          message: 'AUDIT_RETENTION_DAYS must be an integer between 1 and 3650',
        });
      }
    }

    // Backup encryption key ring validation
    if (data.BACKUP_ENCRYPTION_KEYS_JSON && data.BACKUP_ENCRYPTION_KEYS_JSON.trim() !== '') {
      const parsed = parseJsonObject(
        data.BACKUP_ENCRYPTION_KEYS_JSON,
        'BACKUP_ENCRYPTION_KEYS_JSON',
        ctx,
        ['BACKUP_ENCRYPTION_KEYS_JSON']
      );
      if (parsed) {
        const forbiddenKeys = new Map();
        for (const [keyName, keyValue] of [
          ['ENCRYPTION_KEY', data.ENCRYPTION_KEY],
          ['ENCRYPTION_KEY_OLD', data.ENCRYPTION_KEY_OLD],
          ['ENCRYPTION_KEY_NEW', data.ENCRYPTION_KEY_NEW],
          ['AUDIT_INTEGRITY_KEY', data.AUDIT_INTEGRITY_KEY],
          ['OUTBOX_INTEGRITY_KEY', data.OUTBOX_INTEGRITY_KEY],
          ['WEB_SESSION_DIGEST_KEY', data.WEB_SESSION_DIGEST_KEY],
          ['WEB_OAUTH_ATTEMPT_KEY', data.WEB_OAUTH_ATTEMPT_KEY],
          ['WEB_CSRF_HMAC_KEY', data.WEB_CSRF_HMAC_KEY],
        ]) {
          if (typeof keyValue === 'string' && hex64Regex.test(keyValue)) {
            forbiddenKeys.set(keyValue.toLowerCase(), keyName);
          }
        }
        for (const [ringName, ringRaw] of [
          ['AUDIT_INTEGRITY_KEYS_JSON', data.AUDIT_INTEGRITY_KEYS_JSON],
          ['OUTBOX_INTEGRITY_KEYS_JSON', data.OUTBOX_INTEGRITY_KEYS_JSON],
          ['WEB_SESSION_DIGEST_KEYS_JSON', data.WEB_SESSION_DIGEST_KEYS_JSON],
          ['WEB_OAUTH_ATTEMPT_KEYS_JSON', data.WEB_OAUTH_ATTEMPT_KEYS_JSON],
          ['WEB_CSRF_HMAC_KEYS_JSON', data.WEB_CSRF_HMAC_KEYS_JSON],
        ]) {
          if (!ringRaw || ringRaw.trim() === '') continue;
          try {
            const ringParsed = JSON.parse(ringRaw);
            if (ringParsed && typeof ringParsed === 'object' && !Array.isArray(ringParsed)) {
              for (const [ringKeyId, ringSecret] of Object.entries(ringParsed)) {
                if (typeof ringSecret === 'string' && hex64Regex.test(ringSecret)) {
                  forbiddenKeys.set(ringSecret.toLowerCase(), `${ringName}["${ringKeyId}"]`);
                }
              }
            }
          } catch {
            // Invalid ring JSON is already reported by optionalHexKeyRingSchema.
          }
        }
        const entries = Object.entries(parsed);
        if (entries.length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['BACKUP_ENCRYPTION_KEYS_JSON'],
            message: 'BACKUP_ENCRYPTION_KEYS_JSON must contain at least one key',
          });
        }
        for (const [id, secret] of entries) {
          if (!backupKeyIdRegex.test(id)) {
            ctx.addIssue({
              code: 'custom',
              path: ['BACKUP_ENCRYPTION_KEYS_JSON'],
              message: `BACKUP_ENCRYPTION_KEYS_JSON key ID "${id}" must match /^[A-Za-z0-9._-]{1,64}$/`,
            });
          }
          if (typeof secret !== 'string' || !hex64Regex.test(secret)) {
            ctx.addIssue({
              code: 'custom',
              path: ['BACKUP_ENCRYPTION_KEYS_JSON'],
              message:
                'BACKUP_ENCRYPTION_KEYS_JSON key IDs must be non-empty and values 64-character hexadecimal strings',
            });
          } else {
            const reused = forbiddenKeys.get(secret.toLowerCase());
            if (reused) {
              ctx.addIssue({
                code: 'custom',
                path: ['BACKUP_ENCRYPTION_KEYS_JSON'],
                message: `BACKUP_ENCRYPTION_KEYS_JSON key "${id}" must not reuse ${reused}`,
              });
            }
          }
        }
        if (isProduction && !data.BACKUP_ACTIVE_KEY_ID) {
          ctx.addIssue({
            code: 'custom',
            path: ['BACKUP_ACTIVE_KEY_ID'],
            message: 'BACKUP_ACTIVE_KEY_ID is required in production',
          });
        } else if (data.BACKUP_ACTIVE_KEY_ID) {
          if (!backupKeyIdRegex.test(data.BACKUP_ACTIVE_KEY_ID)) {
            ctx.addIssue({
              code: 'custom',
              path: ['BACKUP_ACTIVE_KEY_ID'],
              message: 'BACKUP_ACTIVE_KEY_ID must match /^[A-Za-z0-9._-]{1,64}$/',
            });
          } else if (!Object.prototype.hasOwnProperty.call(parsed, data.BACKUP_ACTIVE_KEY_ID)) {
            ctx.addIssue({
              code: 'custom',
              path: ['BACKUP_ACTIVE_KEY_ID'],
              message: 'BACKUP_ACTIVE_KEY_ID is absent from BACKUP_ENCRYPTION_KEYS_JSON',
            });
          }
        }
      }
    } else if (isProduction) {
      ctx.addIssue({
        code: 'custom',
        path: ['BACKUP_ENCRYPTION_KEYS_JSON'],
        message: 'BACKUP_ENCRYPTION_KEYS_JSON is required in production',
      });
    }

    const trimmedOffsiteDir = data.BACKUP_OFFSITE_DIR?.trim();
    if (!trimmedOffsiteDir) {
      if (isProduction) {
        ctx.addIssue({
          code: 'custom',
          path: ['BACKUP_OFFSITE_DIR'],
          message: 'BACKUP_OFFSITE_DIR is required in production',
        });
      }
    } else if (!path.isAbsolute(trimmedOffsiteDir)) {
      ctx.addIssue({
        code: 'custom',
        path: ['BACKUP_OFFSITE_DIR'],
        message: 'BACKUP_OFFSITE_DIR must be an absolute path',
      });
    }

    // Audit checkpoint interval and backup policy bounds when provided
    validateBoundedInt(data.AUDIT_CHECKPOINT_INTERVAL, 'AUDIT_CHECKPOINT_INTERVAL', 1, 1_000_000);
    validateBoundedInt(data.BACKUP_RETENTION_DAYS, 'BACKUP_RETENTION_DAYS', 1, 3650);
    validateBoundedInt(data.BACKUP_MIN_RECOVERY_COPIES, 'BACKUP_MIN_RECOVERY_COPIES', 1, 1000);
    validateBoundedInt(data.BACKUP_MAX_AGE_MINUTES, 'BACKUP_MAX_AGE_MINUTES', 1, 525_600);
    validateBoundedInt(
      data.BACKUP_MAX_DATABASE_BYTES,
      'BACKUP_MAX_DATABASE_BYTES',
      1,
      256 * 1024 * 1024
    );

    // Web OAuth / session configuration (optional when all unset; fail closed when partially set)
    const webAuthFields = [
      'DISCORD_CLIENT_SECRET',
      'DISCORD_OAUTH_REDIRECT_URI',
      'PURRMISSION_WEB_ORIGIN',
      'WEB_SESSION_IDLE_TTL_SECONDS',
      'WEB_SESSION_ABSOLUTE_TTL_SECONDS',
      'WEB_OAUTH_ATTEMPT_TTL_SECONDS',
      'WEB_SESSION_DIGEST_KEY',
      'WEB_SESSION_DIGEST_KEY_ID',
      'WEB_SESSION_DIGEST_KEYS_JSON',
      'WEB_OAUTH_ATTEMPT_KEY',
      'WEB_OAUTH_ATTEMPT_KEY_ID',
      'WEB_OAUTH_ATTEMPT_KEYS_JSON',
      'WEB_CSRF_HMAC_KEY',
      'WEB_CSRF_HMAC_KEY_ID',
      'WEB_CSRF_HMAC_KEYS_JSON',
    ];
    const webAuthConfigured = webAuthFields.some(
      (field) => data[field] !== undefined && String(data[field]).trim() !== ''
    );

    if (webAuthConfigured) {
      const requiredWebFields = [
        'DISCORD_CLIENT_SECRET',
        'DISCORD_OAUTH_REDIRECT_URI',
        'PURRMISSION_WEB_ORIGIN',
        'WEB_SESSION_DIGEST_KEY',
        'WEB_OAUTH_ATTEMPT_KEY',
        'WEB_CSRF_HMAC_KEY',
      ];
      for (const field of requiredWebFields) {
        if (data[field] === undefined || String(data[field]).trim() === '') {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} is required when web OAuth is configured`,
          });
        }
      }

      const isLoopback = (hostname) => {
        const lower = hostname.toLowerCase();
        return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
      };

      let originProtocol = null;
      if (data.PURRMISSION_WEB_ORIGIN && data.PURRMISSION_WEB_ORIGIN.trim() !== '') {
        const rawOrigin = data.PURRMISSION_WEB_ORIGIN.trim();
        try {
          const parsedOrigin = new URL(rawOrigin);
          if (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') {
            ctx.addIssue({
              code: 'custom',
              path: ['PURRMISSION_WEB_ORIGIN'],
              message: 'PURRMISSION_WEB_ORIGIN must use https: or http: protocol',
            });
          } else if (
            parsedOrigin.username ||
            parsedOrigin.password ||
            parsedOrigin.search ||
            parsedOrigin.hash ||
            parsedOrigin.pathname !== '/' ||
            rawOrigin.endsWith('/')
          ) {
            ctx.addIssue({
              code: 'custom',
              path: ['PURRMISSION_WEB_ORIGIN'],
              message:
                'PURRMISSION_WEB_ORIGIN must be an exact origin without path, query, fragment, or trailing slash',
            });
          } else if (isProduction && parsedOrigin.protocol !== 'https:') {
            ctx.addIssue({
              code: 'custom',
              path: ['PURRMISSION_WEB_ORIGIN'],
              message: 'PURRMISSION_WEB_ORIGIN must use https: in production',
            });
          } else if (
            !isProduction &&
            parsedOrigin.protocol === 'http:' &&
            !isLoopback(parsedOrigin.hostname)
          ) {
            ctx.addIssue({
              code: 'custom',
              path: ['PURRMISSION_WEB_ORIGIN'],
              message: 'HTTP PURRMISSION_WEB_ORIGIN is only permitted for loopback hosts',
            });
          } else {
            originProtocol = parsedOrigin.protocol;
          }
        } catch {
          ctx.addIssue({
            code: 'custom',
            path: ['PURRMISSION_WEB_ORIGIN'],
            message: 'PURRMISSION_WEB_ORIGIN must be a valid URL origin',
          });
        }
      }

      let redirectProtocol = null;
      if (data.DISCORD_OAUTH_REDIRECT_URI && data.DISCORD_OAUTH_REDIRECT_URI.trim() !== '') {
        const rawRedirect = data.DISCORD_OAUTH_REDIRECT_URI.trim();
        try {
          const parsedRedirect = new URL(rawRedirect);
          if (parsedRedirect.protocol !== 'https:' && parsedRedirect.protocol !== 'http:') {
            ctx.addIssue({
              code: 'custom',
              path: ['DISCORD_OAUTH_REDIRECT_URI'],
              message: 'DISCORD_OAUTH_REDIRECT_URI must use https: or http: protocol',
            });
          } else if (parsedRedirect.username || parsedRedirect.password || parsedRedirect.hash) {
            ctx.addIssue({
              code: 'custom',
              path: ['DISCORD_OAUTH_REDIRECT_URI'],
              message: 'DISCORD_OAUTH_REDIRECT_URI must not include credentials or fragment',
            });
          } else if (isProduction && parsedRedirect.protocol !== 'https:') {
            ctx.addIssue({
              code: 'custom',
              path: ['DISCORD_OAUTH_REDIRECT_URI'],
              message: 'DISCORD_OAUTH_REDIRECT_URI must use https: in production',
            });
          } else if (
            !isProduction &&
            parsedRedirect.protocol === 'http:' &&
            !isLoopback(parsedRedirect.hostname)
          ) {
            ctx.addIssue({
              code: 'custom',
              path: ['DISCORD_OAUTH_REDIRECT_URI'],
              message: 'HTTP DISCORD_OAUTH_REDIRECT_URI is only permitted for loopback hosts',
            });
          } else {
            redirectProtocol = parsedRedirect.protocol;
          }
        } catch {
          ctx.addIssue({
            code: 'custom',
            path: ['DISCORD_OAUTH_REDIRECT_URI'],
            message: 'DISCORD_OAUTH_REDIRECT_URI must be a valid URL',
          });
        }
      }

      if (originProtocol && redirectProtocol && originProtocol !== redirectProtocol) {
        ctx.addIssue({
          code: 'custom',
          path: ['DISCORD_OAUTH_REDIRECT_URI'],
          message:
            'DISCORD_OAUTH_REDIRECT_URI and PURRMISSION_WEB_ORIGIN must use the same URL scheme',
        });
      }

      validateBoundedInt(
        data.WEB_SESSION_IDLE_TTL_SECONDS,
        'WEB_SESSION_IDLE_TTL_SECONDS',
        1,
        1800
      );
      validateBoundedInt(
        data.WEB_SESSION_ABSOLUTE_TTL_SECONDS,
        'WEB_SESSION_ABSOLUTE_TTL_SECONDS',
        1,
        43200
      );
      validateBoundedInt(
        data.WEB_OAUTH_ATTEMPT_TTL_SECONDS,
        'WEB_OAUTH_ATTEMPT_TTL_SECONDS',
        1,
        600
      );
      const idleTtl =
        data.WEB_SESSION_IDLE_TTL_SECONDS && data.WEB_SESSION_IDLE_TTL_SECONDS.trim() !== ''
          ? Number(data.WEB_SESSION_IDLE_TTL_SECONDS)
          : 1800;
      const absTtl =
        data.WEB_SESSION_ABSOLUTE_TTL_SECONDS && data.WEB_SESSION_ABSOLUTE_TTL_SECONDS.trim() !== ''
          ? Number(data.WEB_SESSION_ABSOLUTE_TTL_SECONDS)
          : 43200;
      if (Number.isSafeInteger(idleTtl) && Number.isSafeInteger(absTtl) && idleTtl > absTtl) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEB_SESSION_IDLE_TTL_SECONDS'],
          message: 'WEB_SESSION_IDLE_TTL_SECONDS must not exceed WEB_SESSION_ABSOLUTE_TTL_SECONDS',
        });
      }

      for (const idField of [
        'WEB_SESSION_DIGEST_KEY_ID',
        'WEB_OAUTH_ATTEMPT_KEY_ID',
        'WEB_CSRF_HMAC_KEY_ID',
      ]) {
        const rawId = data[idField];
        if (rawId !== undefined && rawId.trim() !== '' && !keyIdRegex.test(rawId.trim())) {
          ctx.addIssue({
            code: 'custom',
            path: [idField],
            message: `${idField} contains invalid key ID "${rawId}"`,
          });
        }
      }

      // Enforce purpose separation across web keys and core/audit/outbox keys
      const usedHexKeys = new Map();
      for (const [label, value] of [
        ['ENCRYPTION_KEY', data.ENCRYPTION_KEY],
        ['ENCRYPTION_KEY_OLD', data.ENCRYPTION_KEY_OLD],
        ['ENCRYPTION_KEY_NEW', data.ENCRYPTION_KEY_NEW],
        ['AUDIT_INTEGRITY_KEY', data.AUDIT_INTEGRITY_KEY],
        ['OUTBOX_INTEGRITY_KEY', data.OUTBOX_INTEGRITY_KEY],
      ]) {
        if (typeof value === 'string' && hex64Regex.test(value)) {
          usedHexKeys.set(value.toLowerCase(), label);
        }
      }

      const webKeyGroups = [
        [
          'WEB_SESSION_DIGEST_KEY',
          data.WEB_SESSION_DIGEST_KEY,
          'WEB_SESSION_DIGEST_KEYS_JSON',
          data.WEB_SESSION_DIGEST_KEYS_JSON,
        ],
        [
          'WEB_OAUTH_ATTEMPT_KEY',
          data.WEB_OAUTH_ATTEMPT_KEY,
          'WEB_OAUTH_ATTEMPT_KEYS_JSON',
          data.WEB_OAUTH_ATTEMPT_KEYS_JSON,
        ],
        [
          'WEB_CSRF_HMAC_KEY',
          data.WEB_CSRF_HMAC_KEY,
          'WEB_CSRF_HMAC_KEYS_JSON',
          data.WEB_CSRF_HMAC_KEYS_JSON,
        ],
      ];

      for (const [primaryField, primaryVal, ringField, ringVal] of webKeyGroups) {
        const groupValues = [];
        if (typeof primaryVal === 'string' && hex64Regex.test(primaryVal)) {
          groupValues.push([primaryField, primaryVal.toLowerCase()]);
        }
        if (typeof ringVal === 'string' && ringVal.trim() !== '') {
          try {
            const parsedRing = JSON.parse(ringVal);
            if (parsedRing && typeof parsedRing === 'object' && !Array.isArray(parsedRing)) {
              for (const [kid, secret] of Object.entries(parsedRing)) {
                if (typeof secret === 'string' && hex64Regex.test(secret)) {
                  groupValues.push([ringField, secret.toLowerCase(), kid]);
                }
              }
            }
          } catch {
            // Reported by optionalHexKeyRingSchema
          }
        }

        const groupHexSet = new Set();
        for (const [fieldPath, hex, kid] of groupValues) {
          const existing = usedHexKeys.get(hex);
          if (existing) {
            ctx.addIssue({
              code: 'custom',
              path: [fieldPath],
              message: `${kid ? `${fieldPath}["${kid}"]` : fieldPath} must be purpose-separated and must not reuse ${existing}`,
            });
          }
          groupHexSet.add(hex);
        }
        for (const hex of groupHexSet) {
          usedHexKeys.set(hex, primaryField);
        }
      }
    }
  });

// 4. Validate Environment
const validation = envSchema.safeParse(process.env);

if (!validation.success) {
  console.error('❌ CRITICAL: Invalid environment configuration:');
  for (const issue of validation.error.issues) {
    if (issue.path.length === 0) {
      console.error(`   - ${issue.message}`);
    } else {
      console.error(`   - ${issue.path.join('.')}: ${issue.message}`);
    }
  }
  process.exit(1);
}

const { DATABASE_URL } = validation.data;

// 5. Validate Persistence Location (ENFORCEMENT)
if (!DATABASE_URL.startsWith('file:')) {
  console.warn('⚠️  Non-SQLite database detected. Ensure external DB persistence is handled.');
} else {
  // 5a. Extract path from file: prefix (strip query params & decode URI components)
  // Relative SQLite paths are resolved against prisma/ to match Prisma, backup-db.ts, and deploy-migrations.ts.
  const rawDbFilePath = DATABASE_URL.slice('file:'.length).split('?')[0];
  let dbFilePath;
  try {
    dbFilePath = decodeURIComponent(rawDbFilePath);
  } catch {
    console.error('❌ CRITICAL: DATABASE_URL contains invalid URL encoding.');
    process.exit(1);
  }
  if (!dbFilePath) {
    console.error('❌ CRITICAL: DATABASE_URL does not identify a SQLite file path.');
    process.exit(1);
  }
  const absoluteDbPath = path.isAbsolute(dbFilePath)
    ? path.resolve(dbFilePath)
    : path.resolve(process.cwd(), 'prisma', dbFilePath);
  const dbDir = path.dirname(absoluteDbPath);
  const pathSegments = dbDir.split(path.sep);

  // 5b. Check for fragile directory segments
  const volatileSegments = ['prisma', 'apps', 'dist', 'node_modules'];
  const hitVolatile = pathSegments.some((seg) => volatileSegments.includes(seg.toLowerCase()));

  // Specific check for default dev name if directly in cwd
  const isDefaultDev = path.basename(absoluteDbPath) === 'dev.db' && dbDir === process.cwd();

  if (hitVolatile || isDefaultDev) {
    console.error('❌ CRITICAL: DATABASE_URL points to a volatile directory.');
    console.error(`   Identified Path: ${absoluteDbPath}`);
    console.error('   Deployment will result in DATA LOSS as these directories are flushed.');
    console.error('   FIX: Update .env to use DATABASE_URL="file:../data/purrmission.db"');
    process.exit(1);
  }

  // 5c. Enforce "data/" directory usage for SQLite
  if (!pathSegments.includes('data')) {
    console.error(
      '❌ CRITICAL: DATABASE_URL must point to a file inside a "data/" directory for persistence.'
    );
    console.error('   FIX: Update .env to use DATABASE_URL="file:../data/purrmission.db"');
    process.exit(1);
  }
}

console.log('✅ Environment and Persistence validation passed.');
