import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { NotFoundError, ValidationError } from '../../domain/errors.js';
import type { PersonalTOTPMetadataDTO } from '../../domain/metadata_queries.js';
import type { Services } from '../../domain/services.js';
import { createTOTPAccountFromSecret } from '../../domain/totp.js';
import { extractPrincipal, requireRecentAuthForWeb, type AuthenticateHook } from '../auth.js';

const ResourceParamsSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict();

const ListTotpQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(2048).optional(),
    filter: z.string().max(128).optional(),
  })
  .strict();

const CreateTotpAccountSchema = z
  .object({
    accountName: z.string().trim().min(1).max(128),
    secret: z.string().trim().min(1).max(512),
    issuer: z.string().trim().max(128).nullable().optional(),
    backupKey: z.string().trim().min(1).max(512).nullable().optional(),
  })
  .strict();

const UpdateTotpAccountSchema = z
  .object({
    accountName: z.string().trim().min(1).max(128).optional(),
    issuer: z.string().trim().max(128).nullable().optional(),
  })
  .strict()
  .refine((data) => data.accountName !== undefined || data.issuer !== undefined, {
    message: 'At least one of accountName or issuer must be provided.',
  });

const LinkTotpSchema = z
  .object({
    totpAccountId: z.string().uuid(),
    consentId: z.string().uuid(),
  })
  .strict();

const TOTPLinkConsentSchema = z
  .object({
    resourceId: z.string().uuid(),
    initiatingResourceOwnerId: z.string().min(1).max(128),
    delegationPolicy: z
      .object({
        allowDelegation: z.boolean().optional(),
        allowedOperations: z.array(z.literal('totp.code.read')).max(1).optional(),
        allowedAuthFamilies: z.array(z.string().min(1).max(128)).max(8).optional(),
        allowedAudiences: z.array(z.string().min(1).max(128)).max(8).optional(),
        maxGrantTtlSeconds: z.number().int().min(1).max(300).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

const TOTPDelegationConsentSchema = z
  .object({
    requesterId: z.string().min(1).max(128),
    operation: z.literal('totp.code.read'),
    authFamily: z.string().min(1).max(128),
    audience: z.string().min(1).max(128),
  })
  .strict();

const RevealTOTPSchema = z
  .object({
    grantId: z.string().uuid().optional(),
    consentId: z.string().uuid().optional(),
  })
  .strict()
  .nullish();

export function registerTotpRoutes(
  server: FastifyInstance,
  services: Services,
  authenticate: AuthenticateHook
): void {
  // ---------------------------------------------------------------------------
  // Personal TOTP Account Metadata & CRUD (Never exposes a global shared catalog)
  // ---------------------------------------------------------------------------

  server.get<{ Querystring: z.infer<typeof ListTotpQuerySchema> }>(
    '/api/totp',
    {
      preHandler: [authenticate],
      schema: {
        querystring: ListTotpQuerySchema,
      },
    },
    async (req, rep) => {
      const { limit, cursor, filter } = req.query;
      const principal = extractPrincipal(req, req.user.id);

      const page = await services.metadata.listTOTPAccounts(principal, {
        scope: 'PERSONAL',
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(filter !== undefined ? { filter } : {}),
      });

      return rep.header('Cache-Control', 'private, no-store').send({
        items: page.items,
        nextCursor: page.nextCursor,
      });
    }
  );

  server.post<{ Body: z.infer<typeof CreateTotpAccountSchema> }>(
    '/api/totp',
    {
      preHandler: [authenticate],
      schema: {
        body: CreateTotpAccountSchema,
      },
    },
    async (req, rep) => {
      const { accountName, secret, issuer, backupKey } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      let parsedInput;
      try {
        parsedInput = createTOTPAccountFromSecret(
          principal.subjectId,
          accountName,
          secret,
          issuer ?? undefined
        );
      } catch (err) {
        throw new ValidationError(err instanceof Error ? err.message : 'Invalid TOTP secret');
      }

      const created = await services.resource.createTOTPAccount(
        {
          ...parsedInput,
          ...(backupKey ? { backupKey } : {}),
        },
        principal
      );

      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'TOTP_ACCOUNT',
        {
          totpAccountId: created.id,
          targetVersion: created.version,
          accountVersion: created.version,
        }
      );

      const dto: PersonalTOTPMetadataDTO = {
        kind: 'TOTP_ACCOUNT',
        scope: 'PERSONAL',
        id: created.id,
        accountName: created.accountName,
        issuer: created.issuer ?? null,
        accountVersion: created.version,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
        capabilities,
      };

      return rep.header('Cache-Control', 'no-store').status(201).send(dto);
    }
  );

  server.get<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/totp/:id',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      const account = await services.resource.getTOTPAccountMetadata(id, principal);
      if (!account) {
        throw new NotFoundError('TOTP account not found');
      }

      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'TOTP_ACCOUNT',
        {
          totpAccountId: account.id,
          targetVersion: account.version,
          accountVersion: account.version,
        }
      );

      const dto: PersonalTOTPMetadataDTO = {
        kind: 'TOTP_ACCOUNT',
        scope: 'PERSONAL',
        id: account.id,
        accountName: account.accountName,
        issuer: account.issuer ?? null,
        accountVersion: account.version,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
        capabilities,
      };

      return rep.header('Cache-Control', 'private, no-store').send(dto);
    }
  );

  server.patch<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof UpdateTotpAccountSchema>;
  }>(
    '/api/totp/:id',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: UpdateTotpAccountSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const { accountName, issuer } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      const updated = await services.resource.updateTOTPAccountMetadata(
        id,
        {
          ...(accountName !== undefined ? { accountName } : {}),
          ...(issuer !== undefined ? { issuer } : {}),
        },
        principal
      );

      const capabilities = await services.metadata.evaluateObjectCapabilities(
        principal,
        'TOTP_ACCOUNT',
        {
          totpAccountId: updated.id,
          targetVersion: updated.version,
          accountVersion: updated.version,
        }
      );

      const dto: PersonalTOTPMetadataDTO = {
        kind: 'TOTP_ACCOUNT',
        scope: 'PERSONAL',
        id: updated.id,
        accountName: updated.accountName,
        issuer: updated.issuer ?? null,
        accountVersion: updated.version,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
        capabilities,
      };

      return rep.header('Cache-Control', 'no-store').send(dto);
    }
  );

  server.delete<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/totp/:id',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      await services.resource.deleteTOTPAccount(id, principal);
      return rep.header('Cache-Control', 'no-store').status(204).send();
    }
  );

  // ---------------------------------------------------------------------------
  // Resource 2FA & TOTP Endpoints
  // ---------------------------------------------------------------------------

  server.get<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/resources/:id/2fa',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      const viewDecision = await services.resource.evaluateCapability(principal, 'resource.view', {
        resourceId: id,
      });
      if (!viewDecision.allowed) {
        throw new NotFoundError('Resource not found');
      }

      const resourceMeta = await services.resource.getResourceMetadata(id);
      if (!resourceMeta) {
        throw new NotFoundError('Resource not found');
      }

      if (!resourceMeta.totpAccountId) {
        const capabilities = await services.metadata.evaluateObjectCapabilities(
          principal,
          'RESOURCE',
          { resourceId: id, targetVersion: resourceMeta.version }
        );
        return rep.header('Cache-Control', 'private, no-store').send({
          kind: 'TOTP_LINK_STATUS',
          scope: 'LINKED',
          resourceId: id,
          linked: false,
          capabilities,
        });
      }

      const page = await services.metadata.listTOTPAccounts(principal, {
        scope: 'LINKED',
        resourceId: id,
        limit: 1,
      });

      const linkedDto = page.items[0];
      if (!linkedDto) {
        throw new NotFoundError('Resource not found');
      }

      if (linkedDto.kind === 'TOTP_ACCOUNT' && linkedDto.scope === 'LINKED') {
        const ownerLinkDecision = await services.resource.evaluateCapability(
          principal,
          'totp.link.manage',
          {
            resourceId: id,
            totpAccountId: linkedDto.id,
            totpLinkOperation: 'LINK',
          }
        );
        if (ownerLinkDecision.allowed) {
          const fullResource = await services.resource.getResource(id);
          return rep.header('Cache-Control', 'private, no-store').send({
            ...linkedDto,
            delegationEnvelope: fullResource?.totpDelegationEnvelope ?? null,
          });
        }
      }

      return rep.header('Cache-Control', 'private, no-store').send(linkedDto);
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof RevealTOTPSchema>;
  }>(
    '/api/resources/:id/2fa/code',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: RevealTOTPSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const userId = req.user.id;
      const principal = extractPrincipal(req, userId);
      const body = req.body;

      const code = await services.ports.revealTOTP(
        principal,
        id,
        body?.grantId,
        body?.consentId,
        req.correlationId
      );
      return rep.header('Cache-Control', 'no-store').send({ code });
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof LinkTotpSchema>;
  }>(
    '/api/resources/:id/2fa/link',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
        body: LinkTotpSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const { totpAccountId, consentId } = req.body;
      const principal = extractPrincipal(req, req.user.id);

      await services.resource.linkTOTPAccount(id, totpAccountId, principal, consentId);
      return rep.header('Cache-Control', 'no-store').status(200).send({ success: true });
    }
  );

  server.delete<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/resources/:id/2fa/link',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params;
      const principal = extractPrincipal(req, req.user.id);

      await services.resource.unlinkTOTPAccount(id, principal);
      return rep.header('Cache-Control', 'no-store').status(204).send();
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof TOTPLinkConsentSchema>;
  }>(
    '/api/totp/:id/link-consents',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema, body: TOTPLinkConsentSchema },
    },
    async (req, rep) => {
      const principal = extractPrincipal(req, req.user.id);
      const consent = await services.resource.createTOTPLinkConsent(
        req.params.id,
        req.body.resourceId,
        principal,
        req.body.initiatingResourceOwnerId,
        req.body.delegationPolicy
      );
      return rep.header('Cache-Control', 'no-store').status(201).send(consent);
    }
  );

  server.post<{
    Params: z.infer<typeof ResourceParamsSchema>;
    Body: z.infer<typeof TOTPDelegationConsentSchema>;
  }>(
    '/api/resources/:id/2fa/delegation-consents',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema, body: TOTPDelegationConsentSchema },
    },
    async (req, rep) => {
      const principal = extractPrincipal(req, req.user.id);
      const consent = await services.resource.createTOTPDelegationConsent(
        { resourceId: req.params.id, ...req.body },
        principal
      );
      return rep.header('Cache-Control', 'no-store').status(201).send(consent);
    }
  );

  server.post<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/totp/:id/code',
    {
      preHandler: [authenticate],
      schema: { params: ResourceParamsSchema },
    },
    async (req, rep) => {
      const principal = extractPrincipal(req, req.user.id);
      const code = await services.resource.revealPersonalTOTPCode(req.params.id, principal);
      return rep.header('Cache-Control', 'no-store').send({ code });
    }
  );

  server.post<{ Params: z.infer<typeof ResourceParamsSchema> }>(
    '/api/totp/:id/recovery',
    {
      preHandler: [authenticate],
      schema: {
        params: ResourceParamsSchema,
      },
    },
    async (req, rep) => {
      const { id } = req.params; // TOTP Account ID
      const principal = extractPrincipal(req, req.user.id);

      // Only enforce recent-auth for web principals when the caller is the authorized owner;
      // unauthorized callers fall through to revealTOTPRecoveryKey so denial audit & 403 are emitted.
      const decision = await services.resource.evaluateCapability(principal, 'totp.recovery.read', {
        totpAccountId: id,
      });
      if (decision.allowed) {
        requireRecentAuthForWeb(req);
      }

      const recoveryKey = await services.resource.revealTOTPRecoveryKey(id, principal);
      return rep.header('Cache-Control', 'no-store').send({ recoveryKey });
    }
  );
}
