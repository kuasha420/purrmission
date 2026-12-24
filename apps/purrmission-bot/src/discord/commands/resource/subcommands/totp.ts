import type { ChatInputCommandInteraction } from 'discord.js';
import type { CommandContext } from '../../context.js';
import { logger } from '../../../../logging/logger.js';
import { rateLimiter } from '../../../../infra/rateLimit.js';
import { hasCapability } from '../../../../domain/policy.js';
import { createDiscordPrincipal } from '../../../../domain/principal.js';
import { OPAQUE_RESOURCE_DENIAL, hasResourceCapability } from '../helpers.js';

export async function handleLink2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const accountId = interaction.options.getString('account', true);
  const consentId = interaction.options.getString('consent-id', true);
  const userId = interaction.user.id;

  const { resources } = context.repositories;
  const principal = createDiscordPrincipal(userId, interaction.id);

  const canLink = await hasCapability(context.repositories, principal, 'totp.link.manage', {
    resourceId,
    totpAccountId: accountId,
    totpLinkOperation: 'LINK',
  });
  if (!canLink.allowed) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    await interaction.reply({
      content: canView
        ? '❌ You do not have permission to link a 2FA account to this resource.'
        : OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  try {
    await context.services.resource.linkTOTPAccount(resourceId, accountId, principal, consentId);

    logger.info('Linked 2FA account to resource', {
      resourceId,
      totpAccountId: accountId,
      userId,
    });

    await interaction.reply({
      content: [
        '✅ **2FA account linked successfully!**',
        '',
        `**Resource:** ${resource.name}`,
        `**2FA Account ID:** \`${accountId}\``,
        '',
        '_Use `/resource 2fa get` to retrieve codes._',
      ].join('\n'),
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to link 2FA account', { error });
    await interaction.reply({
      content: '❌ Failed to link 2FA account. It may already be linked to another resource.',
      ephemeral: true,
    });
  }
}

export async function handleUnlink2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const userId = interaction.user.id;

  const { resources } = context.repositories;
  const principal = createDiscordPrincipal(userId, interaction.id);

  // Look up metadata internally so an external TOTP custody owner (without resource.view)
  // can still unlink their own account per KB §6.7, while outsiders get an opaque denial.
  const resource = await resources.findMetadataById(resourceId);
  const canUnlink = await hasCapability(context.repositories, principal, 'totp.link.manage', {
    resourceId,
    totpAccountId: resource?.totpAccountId ?? undefined,
    totpLinkOperation: 'UNLINK',
  });
  if (!canUnlink.allowed) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    await interaction.reply({
      content: canView
        ? '❌ You do not have permission to unlink the 2FA account from this resource.'
        : OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  try {
    await context.services.resource.unlinkTOTPAccount(resourceId, principal);

    logger.info('Unlinked 2FA account from resource', {
      resourceId,
      userId,
    });

    await interaction.reply({
      content: [
        '✅ **2FA account unlinked successfully!**',
        '',
        `**Resource:** ${resource.name}`,
      ].join('\n'),
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to unlink 2FA account', { error });
    await interaction.reply({
      content: '❌ Failed to unlink 2FA account. Please try again.',
      ephemeral: true,
    });
  }
}

export async function handleGet2FA(
  interaction: ChatInputCommandInteraction,
  context: CommandContext
): Promise<void> {
  const resourceId = interaction.options.getString('resource-id', true);
  const userId = interaction.user.id;

  const { resources } = context.repositories;

  const canReveal = await hasResourceCapability(
    context,
    resourceId,
    userId,
    'totp.code.read',
    undefined,
    interaction.id
  );
  if (!canReveal) {
    const canView = await hasResourceCapability(
      context,
      resourceId,
      userId,
      'resource.view',
      undefined,
      interaction.id
    );
    if (!canView) {
      await interaction.reply({
        content: OPAQUE_RESOURCE_DENIAL,
        ephemeral: true,
      });
      return;
    }

    const resource = await resources.findMetadataById(resourceId);
    if (!resource) {
      await interaction.reply({
        content: OPAQUE_RESOURCE_DENIAL,
        ephemeral: true,
      });
      return;
    }

    // Create approval request for 2FA access (caller already has safe visibility)
    await create2FAAccessRequest(interaction, context, resource.name, resourceId, userId);
    return;
  }

  // Check resource exists via metadata projection only after authorization
  const resource = await resources.findMetadataById(resourceId);
  if (!resource) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Rate limiting
  if (!rateLimiter.check(`${userId}:${resourceId}:get-2fa`)) {
    await interaction.reply({
      content: '❌ Rate limit exceeded. Please wait a few seconds before requesting another code.',
      ephemeral: true,
    });
    return;
  }

  const code = await context.services.resource.revealTOTPCode(
    resourceId,
    createDiscordPrincipal(userId, interaction.id)
  );

  // Send via DM
  try {
    const dm = await interaction.user.createDM();
    await dm.send(
      [
        `🔐 **2FA code for ${resource.name}:**`,
        '',
        `**${code}**`,
        '',
        '_Code is time-based and will expire soon._',
      ].join('\n')
    );

    logger.info('Sent linked 2FA code via DM', {
      resourceId,
      userId,
    });

    await interaction.reply({
      content: '✅ 2FA code sent to your DMs.',
      ephemeral: true,
    });
  } catch (error) {
    logger.error('Failed to DM 2FA code', { error });
    await interaction.reply({
      content: "⚠️ I couldn't send you a DM. Please enable DMs from this server and try again.",
      ephemeral: true,
    });
  }
}

async function create2FAAccessRequest(
  interaction: ChatInputCommandInteraction,
  context: CommandContext,
  resourceName: string,
  resourceId: string,
  requesterId: string
): Promise<void> {
  const { resource: resourceService } = context.services;
  const principal = createDiscordPrincipal(requesterId, interaction.id);

  // Enforce safe visibility before checking TOTP link state
  const canView = await hasCapability(context.repositories, principal, 'resource.view', {
    resourceId,
  });
  if (!canView.allowed) {
    await interaction.reply({
      content: OPAQUE_RESOURCE_DENIAL,
      ephemeral: true,
    });
    return;
  }

  // Validate TOTP account still linked before creating approval request (prevent race condition)
  if (!(await resourceService.hasLinkedTOTP(resourceId))) {
    await interaction.reply({
      content: '❌ No 2FA account is linked to this resource anymore.',
      ephemeral: true,
    });
    return;
  }

  // Create the approval request via DomainPorts (which enqueues outbox events atomically)
  const result = await context.services.ports.createApprovalRequest(
    principal,
    resourceId,
    'totp.code.read',
    null,
    {
      reason: `Requesting access to linked 2FA code on ${resourceName}`,
      expiresInMs: 5 * 60 * 1000, // 5 minutes (shorter for TOTP)
    },
    interaction.id
  );

  if (!result.success || !result.request) {
    logger.warn('Failed to create 2FA access request via DomainPorts', {
      resourceId,
      requesterId,
      error: result.error,
    });
    await interaction.reply({
      content: '❌ Failed to create access request.',
      ephemeral: true,
    });
    return;
  }

  logger.info('Created 2FA access request', {
    requestId: result.request.id,
    resourceId,
    requesterId,
  });

  await interaction.reply({
    content: [
      '🔔 **Access request sent!**',
      '',
      `Your request for 2FA code on **${resourceName}** has been submitted.`,
      '',
      `Request ID: \`${result.request.id}\``,
      '_Guardians will be notified for approval._',
      '_Request expires in 5 minutes (TOTP codes are time-sensitive)._',
    ].join('\n'),
    ephemeral: true,
  });
}
