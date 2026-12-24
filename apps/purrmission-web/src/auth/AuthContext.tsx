import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiClient, defaultApiClient } from '../api/client.js';
import type { WebSessionDTO } from '../api/types.js';
import { isRecentAuthFresh } from './capabilities.js';

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthContextValue {
  status: AuthStatus;
  session: WebSessionDTO | null;
  csrfReady: boolean;
  api: ApiClient;
  refreshSession: () => Promise<WebSessionDTO | null>;
  logout: () => Promise<void>;
  startDiscordLogin: (returnTo?: string) => void;
  startRecentAuth: (returnTo?: string) => void;
  isRecentAuthValid: () => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Ensures client-constructed returnTo paths are strictly same-origin relative dashboard paths.
 */
export function sanitizeReturnTo(returnTo?: string): string {
  if (!returnTo) return '/approvals';
  const trimmed = returnTo.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    trimmed.includes('://') ||
    hasControlCharacter(trimmed)
  ) {
    return '/approvals';
  }
  return trimmed;
}

export function extractReturnToFromLocationState(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null) {
    return undefined;
  }
  const candidate = (state as { returnTo?: unknown }).returnTo;
  return typeof candidate === 'string' ? candidate : undefined;
}

export function buildDiscordLoginUrl(
  returnTo?: string,
  purpose: 'login' | 'recent-auth' = 'login'
): string {
  const safePath = sanitizeReturnTo(returnTo);
  const params = new URLSearchParams({
    returnTo: safePath,
  });
  if (purpose === 'recent-auth') {
    params.set('purpose', 'recent-auth');
  }
  return `/api/auth/discord/login?${params.toString()}`;
}

export interface AuthProviderProps {
  children: ReactNode;
  apiClient?: ApiClient;
}

export function AuthProvider({ children, apiClient = defaultApiClient }: AuthProviderProps) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [session, setSession] = useState<WebSessionDTO | null>(null);

  const refreshSession = useCallback(async (): Promise<WebSessionDTO | null> => {
    try {
      const next = await apiClient.hydrateSession();
      if (next) {
        setSession(next);
        setStatus('authenticated');
        return next;
      }
      setSession(null);
      setStatus('unauthenticated');
      return null;
    } catch {
      setSession(null);
      setStatus('unauthenticated');
      return null;
    }
  }, [apiClient]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    apiClient
      .hydrateSession(controller.signal)
      .then((next) => {
        if (!active) return;
        if (next) {
          setSession(next);
          setStatus('authenticated');
        } else {
          setSession(null);
          setStatus('unauthenticated');
        }
      })
      .catch(() => {
        if (!active) return;
        setSession(null);
        setStatus('unauthenticated');
      });

    const unsubscribeUnauthorized = apiClient.onUnauthorized(() => {
      if (!active) return;
      setSession(null);
      setStatus('unauthenticated');
    });

    return () => {
      active = false;
      controller.abort();
      unsubscribeUnauthorized();
    };
  }, [apiClient]);

  const logout = useCallback(async () => {
    try {
      await apiClient.logout();
    } finally {
      setSession(null);
      setStatus('unauthenticated');
    }
  }, [apiClient]);

  const startDiscordLogin = useCallback((returnTo?: string) => {
    window.location.assign(buildDiscordLoginUrl(returnTo, 'login'));
  }, []);

  const startRecentAuth = useCallback((returnTo?: string) => {
    const target = returnTo ?? `${window.location.pathname}${window.location.search}`;
    window.location.assign(buildDiscordLoginUrl(target, 'recent-auth'));
  }, []);

  const isRecentAuthValid = useCallback(() => {
    return isRecentAuthFresh(session?.recentAuthAt ?? null);
  }, [session?.recentAuthAt]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      session,
      csrfReady: apiClient.hasCsrfToken(),
      api: apiClient,
      refreshSession,
      logout,
      startDiscordLogin,
      startRecentAuth,
      isRecentAuthValid,
    }),
    [
      status,
      session,
      apiClient,
      refreshSession,
      logout,
      startDiscordLogin,
      startRecentAuth,
      isRecentAuthValid,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
