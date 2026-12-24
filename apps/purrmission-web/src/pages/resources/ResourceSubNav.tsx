import { useMemo } from 'react';
import type { ResourceRecordDTO } from '../../api/ops.api.js';
import { hasExactCapability } from '../../auth/capabilities.js';
import { SectionSubNav, type SubNavItem } from '../ops.shared.js';

export type ResourceSection = 'overview' | 'secrets' | 'guardians' | 'api-keys' | 'settings';

export function ResourceSubNav({
  resourceId,
  resource,
  active,
}: {
  resourceId: string;
  resource: ResourceRecordDTO | null;
  active: ResourceSection;
}) {
  const items = useMemo<readonly SubNavItem[]>(() => {
    const target = { type: 'RESOURCE' as const, id: resourceId };
    const caps = resource?.capabilities;
    const list: SubNavItem[] = [
      {
        label: 'Overview',
        to: `/resources/${resourceId}`,
        active: active === 'overview',
      },
    ];

    if (active === 'secrets' || hasExactCapability(caps, 'secret.metadata.read', target)) {
      list.push({
        label: 'Secrets',
        to: `/resources/${resourceId}/secrets`,
        active: active === 'secrets',
      });
    }

    if (
      active === 'guardians' ||
      hasExactCapability(caps, 'guardian.view', target) ||
      hasExactCapability(caps, 'guardian.context.read', target)
    ) {
      list.push({
        label: 'Guardians',
        to: `/resources/${resourceId}/guardians`,
        active: active === 'guardians',
      });
    }

    if (active === 'api-keys' || hasExactCapability(caps, 'resource.api-key.list', target)) {
      list.push({
        label: 'API keys',
        to: `/resources/${resourceId}/api-keys`,
        active: active === 'api-keys',
      });
    }

    if (hasExactCapability(caps, 'totp.metadata.read', target)) {
      list.push({
        label: 'Linked TOTP',
        to: `/resources/${resourceId}/totp`,
        active: false,
      });
    }

    if (
      hasExactCapability(caps, 'audit.queue.read', target) ||
      hasExactCapability(caps, 'audit.full.read', target)
    ) {
      list.push({
        label: 'Audit',
        to: `/resources/${resourceId}/audit`,
        active: false,
      });
    }

    if (active === 'settings' || hasExactCapability(caps, 'resource.policy.manage', target)) {
      list.push({
        label: 'Settings',
        to: `/resources/${resourceId}/settings`,
        active: active === 'settings',
      });
    }

    return list;
  }, [active, resource?.capabilities, resourceId]);

  return <SectionSubNav label="Resource sections" items={items} />;
}
