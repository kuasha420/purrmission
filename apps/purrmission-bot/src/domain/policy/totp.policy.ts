import type { EvaluationResult } from '../models.js';
import { isServicePrincipal, type PolicyEvaluationContext } from './shared.js';

export async function evaluateTotpCapability(
  ctx: PolicyEvaluationContext
): Promise<EvaluationResult | null> {
  const {
    repositories,
    principal,
    capability,
    context,
    userId,
    resourceId,
    isResourceOwner,
    pMemberRole,
    allow,
    deny,
  } = ctx;

  switch (capability) {
    // --- TOTP CAPABILITIES ---
    case 'totp.metadata.read':
      if (isServicePrincipal(principal) && resourceId) {
        return allow('SERVICE', 'Target-bound service credential can read TOTP metadata.');
      }
      if (context.totpAccountId && repositories.totp && userId) {
        const account = await repositories.totp.findMetadataById(context.totpAccountId);
        if (account?.ownerDiscordUserId === userId) {
          return allow('OWNER', 'Personal TOTP Owner can read account metadata', ['TOTP_OWNER']);
        }
      }
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can read TOTP metadata');
      if (pMemberRole === 'WRITER') return allow('WRITER', 'Project Writer can read TOTP metadata');
      if (pMemberRole === 'READER') return allow('READER', 'Project Reader can read TOTP metadata');
      return deny('NO_ROLE', 'No TOTP metadata access');

    case 'totp.code.read':
      if (!context.resourceId && context.totpAccountId && repositories.totp && userId) {
        const account = await repositories.totp.findMetadataById(context.totpAccountId);
        if (account?.ownerDiscordUserId === userId) {
          return allow('OWNER', 'Personal TOTP Owner can read their current code', ['TOTP_OWNER']);
        }
      }
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can read TOTP code');
      return deny('NO_ROLE', 'No direct TOTP code read access');

    case 'totp.recovery.read':
      if (context.totpAccountId && repositories.totp && userId) {
        const totpAcc = await repositories.totp.findMetadataById(context.totpAccountId);
        if (totpAcc && totpAcc.ownerDiscordUserId === userId) {
          return allow('OWNER', 'Personal TOTP Owner can view recovery key', ['TOTP_OWNER']);
        }
      }
      return deny(
        'RECOVERY_KEY_OWNER_REQUIRED',
        'Only the personal owner of the TOTP account can view the recovery key'
      );

    case 'totp.link.manage':
      if (isResourceOwner) return allow('OWNER', 'Resource Owner can manage TOTP link');
      if (
        context.totpLinkOperation === 'UNLINK' &&
        context.resourceId &&
        context.totpAccountId &&
        repositories.resources &&
        repositories.totp &&
        userId
      ) {
        const linkedResource = await repositories.resources.findMetadataById(context.resourceId);
        if (linkedResource?.totpAccountId !== context.totpAccountId) {
          return deny(
            'TARGET_SCOPE_MISMATCH',
            'TOTP account is not linked to the requested Resource.'
          );
        }
        const totpAcc = await repositories.totp.findMetadataById(context.totpAccountId);
        if (totpAcc?.ownerDiscordUserId === userId) {
          return allow('OWNER', 'TOTP custody owner can unlink their account', ['TOTP_OWNER']);
        }
      }
      return deny('NO_ROLE', 'Only Resource Owner can manage TOTP link');

    case 'totp.account.manage':
      if (context.totpAccountId && repositories.totp && userId) {
        const totpAcc = await repositories.totp.findMetadataById(context.totpAccountId);
        if (totpAcc && totpAcc.ownerDiscordUserId === userId) {
          return allow('OWNER', 'Personal TOTP Owner can manage account', ['TOTP_OWNER']);
        }
      }
      return deny('NO_ROLE', 'Only the personal owner can manage this TOTP account');

    default:
      return null;
  }
}
