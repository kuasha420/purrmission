import type { EvaluationResult } from '../models.js';
import { isHumanPrincipalType } from '../principal.js';
import { isServicePrincipal, type PolicyEvaluationContext } from './shared.js';

export function evaluateProjectCapability(ctx: PolicyEvaluationContext): EvaluationResult | null {
  const {
    principal,
    capability,
    projectId,
    resolvedEnvironment,
    isProjectOwner,
    pMemberRole,
    allow,
    deny,
  } = ctx;

  switch (capability) {
    // --- PROJECT CAPABILITIES ---
    case 'project.create':
      if (isHumanPrincipalType(principal.type)) {
        return allow('OWNER', 'Authenticated user may create a project.', [
          'AUTHENTICATED_SUBJECT',
        ]);
      }
      return deny('INVALID_AUTH', 'Only an authenticated user may create a project.');

    case 'project.view':
    case 'project.members.view':
      if (isServicePrincipal(principal) && projectId) {
        return allow('SERVICE', 'Target-bound service credential can view project.');
      }
      if (isProjectOwner) return allow('OWNER', 'Project Owner can view project');
      if (pMemberRole === 'WRITER') return allow('WRITER', 'Project Writer can view project');
      if (pMemberRole === 'READER') return allow('READER', 'Project Reader can view project');
      return deny('NO_ROLE', 'No member role on project');

    case 'project.update':
    case 'project.delete':
    case 'project.transfer':
    case 'project.members.manage':
      if (isProjectOwner) return allow('OWNER', 'Project Owner can manage project');
      return deny('NO_ROLE', 'Only Project Owner can manage project');

    // --- ENVIRONMENT CAPABILITIES ---
    case 'environment.view':
      if (isServicePrincipal(principal) && resolvedEnvironment) {
        return allow('SERVICE', 'Target-bound service credential can view environment.');
      }
      if (isProjectOwner) return allow('OWNER', 'Project Owner can view environment');
      if (pMemberRole === 'WRITER') return allow('WRITER', 'Project Writer can view environment');
      if (pMemberRole === 'READER') return allow('READER', 'Project Reader can view environment');
      return deny('NO_ROLE', 'No member role on environment');

    case 'environment.create':
    case 'environment.delete':
      if (isProjectOwner) return allow('OWNER', 'Project Owner can create/delete environments');
      return deny('NO_ROLE', 'Only Project Owner can create/delete environments');

    case 'environment.update':
      if (isProjectOwner) return allow('OWNER', 'Project Owner can update environment');
      if (pMemberRole === 'WRITER') return allow('WRITER', 'Project Writer can update environment');
      return deny('NO_ROLE', 'Only Owner or Writer can update environment');

    default:
      return null;
  }
}
