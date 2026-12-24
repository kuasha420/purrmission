import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDiscordLoginUrl,
  extractReturnToFromLocationState,
  sanitizeReturnTo,
} from './AuthContext.js';

describe('AuthContext returnTo extraction and Discord login URL construction', () => {
  it('extracts string returnTo from router location.state and ignores non-objects or non-strings', () => {
    assert.equal(extractReturnToFromLocationState(null), undefined);
    assert.equal(extractReturnToFromLocationState(undefined), undefined);
    assert.equal(extractReturnToFromLocationState('/projects'), undefined);
    assert.equal(extractReturnToFromLocationState({ other: '/projects' }), undefined);
    assert.equal(extractReturnToFromLocationState({ returnTo: 42 }), undefined);
    assert.equal(extractReturnToFromLocationState({ returnTo: '/projects/123' }), '/projects/123');
  });

  it('builds safe local Discord login URLs falling back to /approvals on unsafe returnTo', () => {
    assert.equal(sanitizeReturnTo(undefined), '/approvals');
    assert.equal(sanitizeReturnTo('//evil.example/steal'), '/approvals');
    assert.equal(sanitizeReturnTo('https://evil.example/steal'), '/approvals');
    assert.equal(sanitizeReturnTo('/projects/42'), '/projects/42');
    assert.equal(
      buildDiscordLoginUrl(extractReturnToFromLocationState({ returnTo: '/resources/abc' })),
      '/api/auth/discord/login?returnTo=%2Fresources%2Fabc'
    );
    assert.equal(
      buildDiscordLoginUrl(extractReturnToFromLocationState(null)),
      '/api/auth/discord/login?returnTo=%2Fapprovals'
    );
  });
});
