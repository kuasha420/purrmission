import type { OutgoingHttpHeaders } from 'node:http';
import type { FastifyReply } from 'fastify';

export const API_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'";

export const SPA_CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://cdn.discordapp.com; connect-src 'self'; script-src 'self'; frame-ancestors 'none'";

export const DEFAULT_VARY_TOKENS = ['Cookie', 'Authorization'] as const;

export const HSTS_HEADER_VALUE = 'max-age=31536000; includeSubDomains';

export type VaryHeaderInput = number | string | readonly string[] | undefined;

/**
 * Merges required Vary header tokens with any existing Vary value without duplicates.
 */
export function mergeVaryHeader(
  existingVary: VaryHeaderInput,
  requiredTokens: readonly string[] = DEFAULT_VARY_TOKENS
): string {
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
  } else if (typeof existingVary === 'number') {
    varyTokens.add(String(existingVary));
  }

  for (const token of requiredTokens) {
    varyTokens.add(token);
  }

  return Array.from(varyTokens).join(', ');
}

export interface BaselineSecurityHeaderOptions {
  contentSecurityPolicy?: string;
  preserveExistingCsp?: boolean;
  isProduction?: boolean;
  varyTokens?: readonly string[];
}

/**
 * Applies baseline security and cache-variance headers directly to a FastifyReply.
 */
export function applyBaselineSecurityHeaders(
  reply: FastifyReply,
  options: BaselineSecurityHeaderOptions = {}
): void {
  const {
    contentSecurityPolicy = API_CONTENT_SECURITY_POLICY,
    preserveExistingCsp = false,
    isProduction = process.env.NODE_ENV === 'production',
    varyTokens = DEFAULT_VARY_TOKENS,
  } = options;

  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');

  if (!preserveExistingCsp || !reply.getHeader('content-security-policy')) {
    reply.header('Content-Security-Policy', contentSecurityPolicy);
  }

  reply.header('Vary', mergeVaryHeader(reply.getHeader('vary'), varyTokens));

  if (isProduction) {
    reply.header('Strict-Transport-Security', HSTS_HEADER_VALUE);
  }
}

/**
 * Builds lowercase baseline security headers for hijacked raw Node responses (e.g., SSE).
 */
export function buildBaselineSecurityHeaders(
  existingVary: VaryHeaderInput,
  options: Omit<BaselineSecurityHeaderOptions, 'preserveExistingCsp'> = {}
): OutgoingHttpHeaders {
  const {
    contentSecurityPolicy = API_CONTENT_SECURITY_POLICY,
    isProduction = process.env.NODE_ENV === 'production',
    varyTokens = DEFAULT_VARY_TOKENS,
  } = options;

  const headers: OutgoingHttpHeaders = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': contentSecurityPolicy,
    vary: mergeVaryHeader(existingVary, varyTokens),
  };

  if (isProduction) {
    headers['strict-transport-security'] = HSTS_HEADER_VALUE;
  }

  return headers;
}
