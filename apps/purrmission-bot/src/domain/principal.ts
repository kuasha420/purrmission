import { randomUUID } from 'node:crypto';
import type { AuthKind, Principal, PrincipalType, ReasonCode } from './models.js';

const AUTH_KIND_BY_PRINCIPAL_TYPE: Readonly<Record<PrincipalType, AuthKind>> = {
  DISCORD_USER: 'DISCORD',
  WEB_SESSION: 'WEB_SESSION',
  WEB_BEARER: 'WEB_BEARER',
  PAWTHY_TOKEN: 'PAWTHY',
  RESOURCE_API_KEY: 'API_KEY',
  SERVICE: 'SERVICE',
};

export const WEB_BEARER_AUDIENCE = 'purrmission-web' as const;

/**
 * Returns true when the principal type represents a human Discord-backed identity.
 */
export function isHumanPrincipalType(
  type: string
): type is Extract<PrincipalType, 'DISCORD_USER' | 'WEB_SESSION' | 'WEB_BEARER' | 'PAWTHY_TOKEN'> {
  return (
    type === 'DISCORD_USER' ||
    type === 'WEB_SESSION' ||
    type === 'WEB_BEARER' ||
    type === 'PAWTHY_TOKEN'
  );
}

/**
 * Returns the canonical authentication family for a principal.
 * Per KB §6.9, web sessions and their child web bearers share the WEB family.
 */
export function authFamilyForPrincipal(principal: Principal): string {
  switch (principal.type) {
    case 'PAWTHY_TOKEN':
      return 'PAWTHY_CLI';
    case 'RESOURCE_API_KEY':
      return 'RESOURCE_KEY';
    case 'SERVICE':
      return 'SERVICE';
    case 'WEB_SESSION':
    case 'WEB_BEARER':
      return 'WEB';
    case 'DISCORD_USER':
      return 'DISCORD';
  }
}

/**
 * Returns the canonical audience for a principal when evaluating or issuing scoped grants.
 * Per KB §6.9, web sessions and their child web bearers share the `purrmission-web` audience.
 */
export function audienceForPrincipal(principal: Principal): string {
  if (principal.audience) return principal.audience;
  switch (principal.type) {
    case 'PAWTHY_TOKEN':
      return 'cli';
    case 'WEB_SESSION':
    case 'WEB_BEARER':
      return WEB_BEARER_AUDIENCE;
    case 'RESOURCE_API_KEY':
      return 'api';
    case 'DISCORD_USER':
    case 'SERVICE':
      return 'purrmission-bot';
  }
}

export interface PrincipalValidationResult {
  valid: boolean;
  reasonCode?: Extract<ReasonCode, 'INVALID_AUTH' | 'AUTH_SUBJECT_MISMATCH' | 'WRONG_AUDIENCE'>;
  safeExplanation?: string;
}

/**
 * Constructs the principal used by Discord interactions. The provider identity is the subject,
 * while the prefixed ID represents the authentication record for this interaction.
 */
export function createDiscordPrincipal(discordUserId: string, correlationId?: string): Principal {
  return {
    type: 'DISCORD_USER',
    id: `discord-interaction:${correlationId ?? randomUUID()}`,
    subjectId: discordUserId,
    authKind: 'DISCORD',
    actorDiscordId: discordUserId,
    correlationId,
  };
}

/**
 * Constructs a principal used by background services and system workers.
 */
export function createServicePrincipal(serviceName: string, correlationId?: string): Principal {
  return {
    type: 'SERVICE',
    id: `service:${serviceName}`,
    subjectId: serviceName,
    authKind: 'SERVICE',
    correlationId,
  };
}

/**
 * Constructs a principal for an authenticated browser web session.
 */
export function createWebSessionPrincipal(
  session: {
    id: string;
    discordUserId: string;
    createdAt: Date;
    lastSeenAt: Date;
    idleExpiresAt: Date;
    absoluteExpiresAt: Date;
    recentAuthAt: Date;
  },
  correlationId?: string
): Principal {
  const effectiveExpiry =
    session.idleExpiresAt.getTime() < session.absoluteExpiresAt.getTime()
      ? session.idleExpiresAt
      : session.absoluteExpiresAt;
  return {
    type: 'WEB_SESSION',
    id: session.id,
    subjectId: session.discordUserId,
    authKind: 'WEB_SESSION',
    actorDiscordId: session.discordUserId,
    createdAt: session.createdAt,
    lastUsedAt: session.lastSeenAt,
    expiresAt: effectiveExpiry,
    recentAuthAt: session.recentAuthAt,
    correlationId,
  };
}

/**
 * Constructs a principal for an authenticated short-lived web bearer token.
 */
export function createWebBearerPrincipal(
  bearer: {
    id: string;
    parentSessionId: string;
    discordUserId: string;
    audience: string;
    createdAt: Date;
    expiresAt: Date;
    lastUsedAt: Date | null;
  },
  parentRecentAuthAt: Date,
  correlationId?: string
): Principal {
  return {
    type: 'WEB_BEARER',
    id: bearer.id,
    subjectId: bearer.discordUserId,
    authKind: 'WEB_BEARER',
    actorDiscordId: bearer.discordUserId,
    audience: bearer.audience,
    parentSessionId: bearer.parentSessionId,
    createdAt: bearer.createdAt,
    lastUsedAt: bearer.lastUsedAt,
    expiresAt: bearer.expiresAt,
    recentAuthAt: parentRecentAuthAt,
    correlationId,
  };
}

/**
 * Returns the only identity that may participate in role and ownership authorization.
 */
export function authorizationSubjectId(principal: Principal): string {
  return principal.subjectId;
}

/**
 * Validates authentication provenance without consulting object roles.
 */
export function validatePrincipal(
  principal: Principal,
  requiredAudience?: string
): PrincipalValidationResult {
  if (!principal.id.trim() || !principal.subjectId.trim()) {
    return {
      valid: false,
      reasonCode: 'INVALID_AUTH',
      safeExplanation: 'Authentication identity is incomplete.',
    };
  }

  if (AUTH_KIND_BY_PRINCIPAL_TYPE[principal.type] !== principal.authKind) {
    return {
      valid: false,
      reasonCode: 'INVALID_AUTH',
      safeExplanation: 'Authentication provenance is invalid.',
    };
  }

  if (
    isHumanPrincipalType(principal.type) &&
    principal.actorDiscordId !== undefined &&
    principal.actorDiscordId !== principal.subjectId
  ) {
    return {
      valid: false,
      reasonCode: 'AUTH_SUBJECT_MISMATCH',
      safeExplanation: 'Authenticated actor does not match the authorization subject.',
    };
  }

  if (principal.type === 'WEB_BEARER' && principal.audience !== WEB_BEARER_AUDIENCE) {
    return {
      valid: false,
      reasonCode: 'WRONG_AUDIENCE',
      safeExplanation: 'Web bearer token must target the purrmission-web audience.',
    };
  }

  if (requiredAudience && principal.audience !== requiredAudience) {
    return {
      valid: false,
      reasonCode: 'WRONG_AUDIENCE',
      safeExplanation: 'Credential audience is not valid for this operation.',
    };
  }

  return { valid: true };
}
