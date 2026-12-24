import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

import { loadAuditSecurityConfig, type AuditSecurityConfig } from '../config/auditSecurity.js';
import {
  correlationStorage,
  createCorrelationId,
  requireValidCorrelationId,
} from '../logging/correlationContext.js';
import type { AuditMetadata, CreateOutboxEventInput, OutboxEvent } from './models.js';

type SafePayloadValue = string | number | boolean | null;

export function canonicalize(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalize(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function signEnvelope(key: Buffer, envelope: Record<string, unknown>): string {
  return createHmac('sha256', key).update(canonicalize(envelope)).digest('hex');
}

export interface OperationContext {
  correlationId: string;
  causationId: string | null;
}

export function createOperationContext(
  input: {
    correlationId?: string | null;
    causationId?: string | null;
  } = {}
): OperationContext {
  const store = correlationStorage.getStore();
  const correlationId = requireValidCorrelationId(
    input.correlationId ?? store?.correlationId ?? createCorrelationId()
  );
  const inheritedCausation =
    input.causationId === null ? null : (input.causationId ?? store?.causationId ?? null);
  return {
    correlationId,
    causationId: inheritedCausation === null ? null : requireValidCorrelationId(inheritedCausation),
  };
}

export function buildOutboxEvent(
  input: Omit<
    CreateOutboxEventInput,
    | 'id'
    | 'createdAt'
    | 'schemaVersion'
    | 'correlationId'
    | 'integrityKeyId'
    | 'integrityHash'
    | 'payload'
  > & { id?: string; correlationId?: string; createdAt?: Date; payload: AuditMetadata },
  config: AuditSecurityConfig = loadAuditSecurityConfig()
): Omit<CreateOutboxEventInput, 'id'> & { id: string } {
  const context = createOperationContext({
    correlationId: input.correlationId,
    causationId: input.causationId,
  });
  const allowed =
    input.eventType === 'REQUEST_CREATED' ||
    input.eventType === 'REQUEST_CREATED_GUARDIAN_NOTIFICATION'
      ? new Set(['requestId', 'resourceId', 'recipientId'])
      : input.eventType === 'APPROVAL_CALLBACK'
        ? new Set([
            'requestId',
            'destinationId',
            'status',
            'targetVersion',
            'grantId',
            'idempotencyKey',
          ])
        : null;
  if (!allowed) throw new Error(`Unregistered outbox event type: ${input.eventType}`);
  const payload: AuditMetadata = {};
  for (const [key, value] of Object.entries(input.payload)) {
    if (
      !allowed.has(key) ||
      (value !== null && !['string', 'number', 'boolean'].includes(typeof value))
    ) {
      throw new Error(`Outbox payload field is not registered for ${input.eventType}: ${key}`);
    }
    payload[key] = value as SafePayloadValue;
  }
  const unsigned = {
    id: input.id ?? randomUUID(),
    schemaVersion: 1,
    eventType: input.eventType,
    resourceId: input.resourceId ?? null,
    requestId: input.requestId ?? null,
    destinationId: input.destinationId ?? null,
    recipientId: input.recipientId ?? null,
    deliveryId: input.deliveryId ?? null,
    correlationId: context.correlationId,
    causationId: context.causationId,
    integrityKeyId: config.outboxIntegrityKeyId,
    payload,
    createdAt: input.createdAt ?? new Date(),
  };
  return {
    ...unsigned,
    integrityHash: signEnvelope(config.outboxIntegrityKey, unsigned),
  };
}

export function verifyOutboxIntegrity(
  event: OutboxEvent,
  config: AuditSecurityConfig = loadAuditSecurityConfig()
): boolean {
  if (event.integrityKeyId === 'legacy-unverified') return false;
  const key =
    config.outboxIntegrityKeys?.get(event.integrityKeyId) ??
    (event.integrityKeyId === config.outboxIntegrityKeyId ? config.outboxIntegrityKey : undefined);
  if (!key) return false;
  const unsigned = Object.fromEntries(
    Object.entries(event).filter(
      ([key]) =>
        ![
          'status',
          'attempts',
          'lastErrorCode',
          'updatedAt',
          'integrityHash',
          'claimedAt',
          'claimExpiresAt',
          'claimedBy',
          'nextRetryAt',
        ].includes(key)
    )
  );
  const expected = signEnvelope(key, unsigned);
  const left = Buffer.from(event.integrityHash, 'hex');
  const right = Buffer.from(expected, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}
