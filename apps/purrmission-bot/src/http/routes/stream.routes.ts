import type { OutgoingHttpHeaders } from 'node:http';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { AccessDeniedError } from '../../domain/auth.js';
import { ForbiddenError } from '../../domain/errors.js';
import {
  ApprovalEventBroker,
  isTerminalApprovalStatus,
  sanitizeApprovalEvent,
  SubscriberLimitError,
  type ApprovalEvent,
} from '../../domain/events/approval-events.js';
import type { ApprovalRequest, ApprovalStatus, Principal } from '../../domain/models.js';
import { isHumanPrincipalType } from '../../domain/principal.js';
import type { Services } from '../../domain/services.js';
import { rateLimiter as defaultRateLimiter, type RateLimiter } from '../../infra/rateLimit.js';
import { logger } from '../../logging/logger.js';
import { extractPrincipal, type AuthenticateHook } from '../auth.js';

export const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 15_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface StreamRouteOptions {
  /** Override the broker (defaults to `services.approval.events`). */
  broker?: ApprovalEventBroker;
  /** Override keepalive comment interval in ms (default: 15000ms). */
  keepAliveIntervalMs?: number;
  /** Override SSE open rate limiter (defaults to global `rateLimiter`). */
  rateLimiter?: RateLimiter;
}

const RequestStreamParamsSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
  })
  .strict();

function formatSseData(event: ApprovalEvent): string {
  const safePayload = sanitizeApprovalEvent(event);
  return `data: ${JSON.stringify(safePayload)}\n\n`;
}

function buildSnapshotEvent(approvalRequest: ApprovalRequest, now: Date): ApprovalEvent {
  const isAlreadyExpired = approvalRequest.status === 'PENDING' && approvalRequest.expiresAt <= now;
  const effectiveStatus: ApprovalStatus = isAlreadyExpired ? 'EXPIRED' : approvalRequest.status;
  const snapshotTimestamp = isAlreadyExpired
    ? approvalRequest.expiresAt
    : (approvalRequest.resolvedAt ?? approvalRequest.cancelledAt ?? approvalRequest.createdAt);

  return sanitizeApprovalEvent({
    requestId: approvalRequest.id,
    resourceId: approvalRequest.resourceId,
    status: effectiveStatus,
    action: approvalRequest.action,
    requesterId: approvalRequest.requesterId,
    updatedAt: snapshotTimestamp.toISOString(),
    eventType: isAlreadyExpired ? 'REQUEST_EXPIRED' : 'REQUEST_SNAPSHOT',
  });
}

function writeSseHeaders(reply: FastifyReply): void {
  const existingHeaders = reply.getHeaders();
  const headers: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(existingHeaders)) {
    if (value !== undefined) {
      headers[key.toLowerCase()] = Array.isArray(value) ? [...value] : value;
    }
  }
  headers['content-type'] = 'text/event-stream; charset=utf-8';
  headers['cache-control'] = 'no-store';
  headers['connection'] = 'keep-alive';
  headers['x-accel-buffering'] = 'no';
  headers['x-content-type-options'] = 'nosniff';
  headers['referrer-policy'] = 'no-referrer';
  headers['content-security-policy'] = "default-src 'none'; frame-ancestors 'none'";

  const existingVary = reply.getHeader('vary');
  const varyTokens = new Set<string>();
  if (typeof existingVary === 'string') {
    for (const token of existingVary.split(',')) {
      const trimmed = token.trim();
      if (trimmed) varyTokens.add(trimmed);
    }
  } else if (Array.isArray(existingVary)) {
    for (const item of existingVary) {
      for (const token of String(item).split(',')) {
        const trimmed = token.trim();
        if (trimmed) varyTokens.add(trimmed);
      }
    }
  }
  varyTokens.add('Cookie');
  varyTokens.add('Authorization');
  headers['vary'] = Array.from(varyTokens).join(', ');

  if (process.env.NODE_ENV === 'production') {
    headers['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
  }

  reply.hijack();
  reply.raw.writeHead(200, headers);
  reply.raw.flushHeaders?.();
}

async function isPrincipalStillActive(services: Services, principal: Principal): Promise<boolean> {
  if (principal.type === 'WEB_SESSION' || principal.type === 'WEB_BEARER') {
    return services.webAuth.isPrincipalActive(principal);
  }
  if (principal.type === 'PAWTHY_TOKEN' || principal.type === 'RESOURCE_API_KEY') {
    return services.auth.isCredentialActive(principal.id);
  }
  if (principal.type === 'SERVICE') {
    if (principal.credentialTarget !== undefined) {
      return services.auth.isCredentialActive(principal.id);
    }
    return !principal.expiresAt || principal.expiresAt > new Date();
  }
  return true;
}

async function canViewApprovalEvent(
  services: Services,
  principal: Principal,
  requestId: string,
  resourceId: string
): Promise<boolean> {
  const ownAuth = await services.resource.evaluateCapability(principal, 'request.view-own', {
    requestId,
    resourceId,
  });
  if (ownAuth.allowed) {
    return true;
  }

  const queueAuth = await services.resource.evaluateCapability(principal, 'request.queue.view', {
    requestId,
    resourceId,
  });
  return queueAuth.allowed;
}

export function registerStreamRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook,
  options: StreamRouteOptions = {}
): void {
  const broker = options.broker ?? services.approval.events;
  const limiter = options.rateLimiter ?? defaultRateLimiter;
  const keepAliveIntervalMs =
    options.keepAliveIntervalMs !== undefined &&
    Number.isFinite(options.keepAliveIntervalMs) &&
    options.keepAliveIntervalMs > 0
      ? options.keepAliveIntervalMs
      : DEFAULT_SSE_KEEPALIVE_INTERVAL_MS;

  const activeCleanups = new Set<() => void>();

  server.addHook('onClose', async () => {
    for (const cleanup of [...activeCleanups]) {
      cleanup();
    }
    activeCleanups.clear();
  });

  // ---------------------------------------------------------------------------
  // Single-request SSE stream (Pawthy CLI & web request detail view)
  // ---------------------------------------------------------------------------
  server.get<{ Params: z.infer<typeof RequestStreamParamsSchema> }>(
    '/api/requests/:id/stream',
    {
      preHandler: [authenticate],
      schema: {
        params: RequestStreamParamsSchema,
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const principal = extractPrincipal(request, request.user.id);

      if (!limiter.check(`sse:open:${principal.subjectId}`)) {
        return reply
          .header('Cache-Control', 'no-store')
          .header('Retry-After', '5')
          .status(429)
          .send({
            error: 'slow_down',
            message: 'Too many SSE stream connections opened. Please retry shortly.',
          });
      }

      let approvalRequest;
      try {
        approvalRequest = await services.ports.getApprovalRequest(
          principal,
          id,
          request.correlationId
        );
      } catch (err: unknown) {
        if (err instanceof ForbiddenError || err instanceof AccessDeniedError) {
          return reply.header('Cache-Control', 'no-store').status(404).send({
            error: 'not_found',
            message: 'Request not found',
          });
        }
        throw err;
      }

      if (!approvalRequest) {
        return reply.header('Cache-Control', 'no-store').status(404).send({
          error: 'not_found',
          message: 'Request not found',
        });
      }

      const initialSnapshot = buildSnapshotEvent(approvalRequest, new Date());

      // Terminal requests emit snapshot immediately and close without holding a subscription.
      if (isTerminalApprovalStatus(initialSnapshot.status)) {
        writeSseHeaders(reply);
        reply.raw.write(formatSseData(initialSnapshot));
        reply.raw.end();
        return;
      }

      let closed = false;
      let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;
      let unsubscribe: (() => void) | null = null;
      let deliveryChain: Promise<void> = Promise.resolve();

      const cleanup = (): void => {
        if (closed) {
          return;
        }
        closed = true;
        activeCleanups.delete(cleanup);
        if (keepAliveTimer !== null) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = null;
        }
        if (expiryTimer !== null) {
          clearTimeout(expiryTimer);
          expiryTimer = null;
        }
        if (unsubscribe !== null) {
          unsubscribe();
          unsubscribe = null;
        }
        if (!reply.raw.writableEnded && !reply.raw.destroyed) {
          reply.raw.end();
        }
      };

      const safeWrite = (chunk: string): boolean => {
        if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
          cleanup();
          return false;
        }
        try {
          reply.raw.write(chunk);
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      const onBrokerEvent = (event: ApprovalEvent): void => {
        if (closed) {
          return;
        }
        deliveryChain = deliveryChain
          .then(async () => {
            if (closed) {
              return;
            }
            const active = await isPrincipalStillActive(services, principal);
            if (!active || closed) {
              cleanup();
              return;
            }
            const allowed = await canViewApprovalEvent(
              services,
              principal,
              event.requestId,
              event.resourceId
            );
            if (!allowed || closed) {
              cleanup();
              return;
            }
            if (!safeWrite(formatSseData(event))) {
              return;
            }
            if (isTerminalApprovalStatus(event.status)) {
              cleanup();
            }
          })
          .catch((err: unknown) => {
            logger.warn('Failed to forward single-request SSE event', {
              requestId: event.requestId,
              error: err instanceof Error ? err.message : String(err),
            });
            cleanup();
          });
      };

      try {
        unsubscribe = broker.subscribeRequest(
          approvalRequest.id,
          onBrokerEvent,
          principal.subjectId
        );
      } catch (err: unknown) {
        if (err instanceof SubscriberLimitError) {
          return reply
            .header('Cache-Control', 'no-store')
            .header('Retry-After', '5')
            .status(429)
            .send({
              error: 'slow_down',
              message: err.message,
            });
        }
        throw err;
      }

      activeCleanups.add(cleanup);
      request.raw.once('close', cleanup);
      reply.raw.once('close', cleanup);
      reply.raw.once('error', cleanup);

      writeSseHeaders(reply);

      // Re-read after subscribing on the serialized delivery chain to close any
      // transition race between initial authorization and broker subscription.
      deliveryChain = deliveryChain
        .then(async () => {
          if (closed) {
            return;
          }
          const active = await isPrincipalStillActive(services, principal);
          if (!active || closed) {
            cleanup();
            return;
          }
          const latest =
            (await services.approval.getApprovalRequest(approvalRequest.id)) ?? approvalRequest;
          if (closed) {
            return;
          }
          const currentSnapshot = buildSnapshotEvent(latest, new Date());
          if (!safeWrite(formatSseData(currentSnapshot))) {
            return;
          }
          if (isTerminalApprovalStatus(currentSnapshot.status)) {
            cleanup();
          }
        })
        .catch((err: unknown) => {
          logger.warn('Failed to send initial single-request SSE snapshot', {
            requestId: approvalRequest.id,
            error: err instanceof Error ? err.message : String(err),
          });
          cleanup();
        });

      keepAliveTimer = setInterval(() => {
        if (closed) {
          return;
        }
        deliveryChain = deliveryChain
          .then(async () => {
            if (closed) {
              return;
            }
            const active = await isPrincipalStillActive(services, principal);
            if (!active || closed) {
              cleanup();
              return;
            }
            safeWrite(': keepalive\n\n');
          })
          .catch(() => {
            cleanup();
          });
      }, keepAliveIntervalMs);
      keepAliveTimer.unref?.();

      const remainingMs = approvalRequest.expiresAt.getTime() - Date.now();
      if (remainingMs > 0 && remainingMs <= MAX_TIMEOUT_MS) {
        expiryTimer = setTimeout(() => {
          deliveryChain = deliveryChain
            .then(async () => {
              if (closed) {
                return;
              }
              const active = await isPrincipalStillActive(services, principal);
              if (!active || closed) {
                cleanup();
                return;
              }
              const allowed = await canViewApprovalEvent(
                services,
                principal,
                approvalRequest.id,
                approvalRequest.resourceId
              );
              if (!allowed || closed) {
                cleanup();
                return;
              }
              const latest = await services.approval.getApprovalRequest(approvalRequest.id);
              if (closed) {
                return;
              }
              if (!latest || (latest.status === 'PENDING' && latest.expiresAt <= new Date())) {
                safeWrite(
                  formatSseData({
                    requestId: approvalRequest.id,
                    resourceId: approvalRequest.resourceId,
                    status: 'EXPIRED',
                    action: approvalRequest.action,
                    requesterId: approvalRequest.requesterId,
                    updatedAt: new Date().toISOString(),
                    eventType: 'REQUEST_EXPIRED',
                  })
                );
                cleanup();
              } else if (isTerminalApprovalStatus(latest.status)) {
                safeWrite(
                  formatSseData({
                    requestId: latest.id,
                    resourceId: latest.resourceId,
                    status: latest.status,
                    action: latest.action,
                    requesterId: latest.requesterId,
                    updatedAt: (
                      latest.resolvedAt ??
                      latest.cancelledAt ??
                      new Date()
                    ).toISOString(),
                    eventType:
                      latest.status === 'APPROVED'
                        ? 'REQUEST_APPROVED'
                        : latest.status === 'DENIED'
                          ? 'REQUEST_DENIED'
                          : latest.status === 'CANCELLED'
                            ? 'REQUEST_CANCELLED'
                            : 'REQUEST_EXPIRED',
                  })
                );
                cleanup();
              }
            })
            .catch(() => {
              cleanup();
            });
        }, remainingMs);
        expiryTimer.unref?.();
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Multiplexed approval stream (Web dashboard for authenticated humans)
  // ---------------------------------------------------------------------------
  server.get(
    '/api/approvals/stream',
    {
      preHandler: [authenticate],
    },
    async (request, reply) => {
      const principal = extractPrincipal(request, request.user.id);

      if (!isHumanPrincipalType(principal.type)) {
        return reply.header('Cache-Control', 'no-store').status(403).send({
          error: 'INSUFFICIENT_PERMISSIONS',
          message: 'Multiplexed approval stream requires an authenticated human principal.',
        });
      }

      if (
        principal.scopes &&
        !principal.scopes.includes('request.view-own') &&
        !principal.scopes.includes('request.queue.view')
      ) {
        return reply.header('Cache-Control', 'no-store').status(403).send({
          error: 'INSUFFICIENT_PERMISSIONS',
          message: 'Credential lacks request viewing capability scope.',
        });
      }

      if (!limiter.check(`sse:open:${principal.subjectId}`)) {
        return reply
          .header('Cache-Control', 'no-store')
          .header('Retry-After', '5')
          .status(429)
          .send({
            error: 'slow_down',
            message: 'Too many SSE stream connections opened. Please retry shortly.',
          });
      }

      let closed = false;
      let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;
      let deliveryChain: Promise<void> = Promise.resolve();

      const cleanup = (): void => {
        if (closed) {
          return;
        }
        closed = true;
        activeCleanups.delete(cleanup);
        if (keepAliveTimer !== null) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = null;
        }
        if (unsubscribe !== null) {
          unsubscribe();
          unsubscribe = null;
        }
        if (!reply.raw.writableEnded && !reply.raw.destroyed) {
          reply.raw.end();
        }
      };

      const safeWrite = (chunk: string): boolean => {
        if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
          cleanup();
          return false;
        }
        try {
          reply.raw.write(chunk);
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      const onBrokerEvent = (event: ApprovalEvent): void => {
        if (closed) {
          return;
        }
        deliveryChain = deliveryChain
          .then(async () => {
            if (closed) {
              return;
            }
            const active = await isPrincipalStillActive(services, principal);
            if (!active || closed) {
              cleanup();
              return;
            }
            // Live capability check on every event so revoked Guardians stop receiving events immediately.
            const allowed = await canViewApprovalEvent(
              services,
              principal,
              event.requestId,
              event.resourceId
            );
            if (!allowed || closed) {
              return;
            }
            safeWrite(formatSseData(event));
          })
          .catch((err: unknown) => {
            logger.warn('Failed to forward multiplexed SSE approval event', {
              requestId: event.requestId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      };

      try {
        unsubscribe = broker.subscribeAll(onBrokerEvent, principal.subjectId);
      } catch (err: unknown) {
        if (err instanceof SubscriberLimitError) {
          return reply
            .header('Cache-Control', 'no-store')
            .header('Retry-After', '5')
            .status(429)
            .send({
              error: 'slow_down',
              message: err.message,
            });
        }
        throw err;
      }

      activeCleanups.add(cleanup);
      request.raw.once('close', cleanup);
      reply.raw.once('close', cleanup);
      reply.raw.once('error', cleanup);

      writeSseHeaders(reply);
      if (!safeWrite(': connected\n\n')) {
        return;
      }

      keepAliveTimer = setInterval(() => {
        if (closed) {
          return;
        }
        deliveryChain = deliveryChain
          .then(async () => {
            if (closed) {
              return;
            }
            const active = await isPrincipalStillActive(services, principal);
            if (!active || closed) {
              cleanup();
              return;
            }
            safeWrite(': keepalive\n\n');
          })
          .catch(() => {
            cleanup();
          });
      }, keepAliveIntervalMs);
      keepAliveTimer.unref?.();
    }
  );
}
