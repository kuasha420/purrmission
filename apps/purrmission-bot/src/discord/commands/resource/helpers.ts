import type { CommandContext } from '../context.js';
import type { Capability } from '../../../domain/models.js';
import { hasCapability } from '../../../domain/policy.js';
import { createDiscordPrincipal } from '../../../domain/principal.js';

export const MAX_RESOURCE_NAME_LENGTH = 100;
export const OPAQUE_RESOURCE_DENIAL = '❌ Resource not found or you do not have access.';

export async function hasResourceCapability(
  context: CommandContext,
  resourceId: string,
  discordUserId: string,
  capability: Capability,
  fieldName?: string,
  correlationId?: string
): Promise<boolean> {
  const decision = await hasCapability(
    context.repositories,
    createDiscordPrincipal(discordUserId, correlationId),
    capability,
    {
      resourceId,
      ...(fieldName ? { fieldName } : {}),
    }
  );
  return decision.allowed;
}
