import type { ApiErrorPayload, WebSessionDTO, WebSessionUser } from './types.js';

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const UNSAFE_METHODS = new Set<HttpMethod>(['POST', 'PUT', 'PATCH', 'DELETE']);

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;
  readonly correlationId: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(options: {
    status: number;
    code: string;
    message: string;
    retryAfterSeconds?: number;
    correlationId?: string;
    details?: Record<string, unknown>;
  }) {
    super(options.message);
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.correlationId = options.correlationId;
    this.details = options.details;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  get isForbidden(): boolean {
    return this.status === 403;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isConflict(): boolean {
    return this.status === 409;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export interface ApiRequestOptions {
  method?: HttpMethod;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Optional in-memory cache key for GET metadata queries (purged on 401/logout). */
  cacheKey?: string;
  /** Set true to skip automatic single CSRF hydration when token is absent before unsafe requests. */
  skipCsrfHydration?: boolean;
}

export type CacheInvalidator = () => void;
export type UnauthorizedListener = (error: ApiError) => void;

export interface ApiClientConfig {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readNullableString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseRetryAfterSeconds(
  response: Response,
  payload: ApiErrorPayload | null
): number | undefined {
  if (
    typeof payload?.retryAfterSeconds === 'number' &&
    Number.isFinite(payload.retryAfterSeconds)
  ) {
    return Math.max(0, Math.ceil(payload.retryAfterSeconds));
  }
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const numeric = Number(header);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.ceil(numeric);
  }
  const parsedDate = Date.parse(header);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, Math.ceil((parsedDate - Date.now()) / 1000));
  }
  return undefined;
}

function defaultCodeForStatus(status: number): string {
  switch (status) {
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 429:
      return 'RATE_LIMITED';
    default:
      return status >= 500 ? 'SERVER_ERROR' : 'REQUEST_ERROR';
  }
}

function defaultMessageForStatus(status: number): string {
  switch (status) {
    case 401:
      return 'Your session is missing or expired. Sign in again to continue.';
    case 403:
      return 'You do not have permission to perform this action.';
    case 404:
      return 'The requested record was not found or is not accessible.';
    case 409:
      return 'The record changed since you loaded it. Refresh and try again.';
    case 429:
      return 'Too many requests. Wait briefly before retrying.';
    default:
      return 'The request could not be completed.';
  }
}

export function normalizeWebSessionResponse(raw: unknown): WebSessionDTO | null {
  if (!isRecord(raw)) return null;
  if (raw.authenticated === false) return null;

  const nestedUser = isRecord(raw.user) ? raw.user : null;
  const sessionRecord = isRecord(raw.session) ? raw.session : raw;

  const discordUserId =
    readString(raw, 'discordUserId') ??
    readString(sessionRecord, 'discordUserId') ??
    (nestedUser ? readString(nestedUser, 'id') : undefined);

  const csrfToken = readString(raw, 'csrfToken') ?? readString(sessionRecord, 'csrfToken');
  if (!discordUserId || !csrfToken) {
    return null;
  }

  const sessionId =
    readString(raw, 'sessionId') ??
    readString(sessionRecord, 'sessionId') ??
    readString(sessionRecord, 'id') ??
    'current';

  const user: WebSessionUser = {
    id: discordUserId,
    username:
      (nestedUser ? readString(nestedUser, 'username') : undefined) ??
      readString(raw, 'username') ??
      discordUserId,
    globalName:
      (nestedUser ? readNullableString(nestedUser, 'globalName') : null) ??
      readNullableString(raw, 'globalName'),
    avatarUrl:
      (nestedUser ? readNullableString(nestedUser, 'avatarUrl') : null) ??
      readNullableString(raw, 'avatarUrl'),
  };

  return {
    sessionId,
    discordUserId,
    user,
    csrfToken,
    createdAt:
      readString(raw, 'createdAt') ??
      readString(sessionRecord, 'createdAt') ??
      new Date().toISOString(),
    expiresAt:
      readString(raw, 'expiresAt') ??
      readString(sessionRecord, 'expiresAt') ??
      readString(raw, 'absoluteExpiresAt') ??
      readString(sessionRecord, 'absoluteExpiresAt') ??
      new Date().toISOString(),
    idleExpiresAt:
      readNullableString(raw, 'idleExpiresAt') ??
      readNullableString(sessionRecord, 'idleExpiresAt'),
    recentAuthAt:
      readNullableString(raw, 'recentAuthAt') ?? readNullableString(sessionRecord, 'recentAuthAt'),
  };
}

export class ApiClient {
  readonly #baseUrl: string;
  readonly #fetchImpl: typeof fetch;
  /** Strictly in-memory CSRF token hydrated from GET /api/auth/session. Never persisted to storage. */
  #csrfToken: string | null = null;
  /** Ephemeral in-memory metadata query cache. Wiped on 401, logout, or role/session invalidation. */
  readonly #queryCache = new Map<string, unknown>();
  /** Ephemeral in-memory revealed secret/TOTP cache. Wiped on 401, logout, or explicit clear. */
  readonly #secretCache = new Map<string, unknown>();
  readonly #cacheInvalidators = new Set<CacheInvalidator>();
  readonly #unauthorizedListeners = new Set<UnauthorizedListener>();

  constructor(config: ApiClientConfig = {}) {
    this.#baseUrl = (config.baseUrl ?? '').replace(/\/+$/, '');
    this.#fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  hasCsrfToken(): boolean {
    return this.#csrfToken !== null && this.#csrfToken.length > 0;
  }

  setCsrfToken(token: string | null): void {
    this.#csrfToken = token && token.length > 0 ? token : null;
  }

  getCachedQuery<T>(key: string): T | undefined {
    return this.#queryCache.get(key) as T | undefined;
  }

  setCachedQuery<T>(key: string, value: T): void {
    this.#queryCache.set(key, value);
  }

  getEphemeralSecret<T>(key: string): T | undefined {
    return this.#secretCache.get(key) as T | undefined;
  }

  setEphemeralSecret<T>(key: string, value: T): void {
    this.#secretCache.set(key, value);
  }

  clearEphemeralSecrets(): void {
    this.#secretCache.clear();
  }

  registerCacheInvalidator(invalidator: CacheInvalidator): () => void {
    this.#cacheInvalidators.add(invalidator);
    return () => {
      this.#cacheInvalidators.delete(invalidator);
    };
  }

  onUnauthorized(listener: UnauthorizedListener): () => void {
    this.#unauthorizedListeners.add(listener);
    return () => {
      this.#unauthorizedListeners.delete(listener);
    };
  }

  /** Wipes in-memory CSRF token, metadata caches, ephemeral secret caches, and external subscribers. */
  purgeSensitiveState(): void {
    this.#csrfToken = null;
    this.#queryCache.clear();
    this.#secretCache.clear();
    for (const invalidate of this.#cacheInvalidators) {
      try {
        invalidate();
      } catch {
        // Ensure one subscriber error cannot prevent remaining caches from clearing.
      }
    }
  }

  async hydrateSession(signal?: AbortSignal): Promise<WebSessionDTO | null> {
    const response = await this.#fetchImpl(this.#resolveUrl('/api/auth/session'), {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
      },
      signal,
    });

    if (response.status === 401) {
      this.purgeSensitiveState();
      return null;
    }

    if (!response.ok) {
      throw await this.#buildApiError(response);
    }

    const raw: unknown = await this.#safeParseJson(response);
    const session = normalizeWebSessionResponse(raw);
    if (!session) {
      this.purgeSensitiveState();
      return null;
    }

    this.#csrfToken = session.csrfToken;
    return session;
  }

  async logout(): Promise<void> {
    try {
      if (this.#csrfToken) {
        await this.request<void>('/api/auth/logout', {
          method: 'POST',
          skipCsrfHydration: true,
        });
      }
    } finally {
      this.purgeSensitiveState();
    }
  }

  async request<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    const method: HttpMethod = options.method ?? 'GET';
    const isUnsafe = UNSAFE_METHODS.has(method);

    if (isUnsafe && !this.#csrfToken && !options.skipCsrfHydration) {
      await this.hydrateSession(options.signal);
    }

    if (isUnsafe && !this.#csrfToken) {
      const error = new ApiError({
        status: 401,
        code: 'CSRF_TOKEN_MISSING',
        message: 'Session verification token is unavailable. Sign in again to continue.',
      });
      this.#handleUnauthorized(error);
      throw error;
    }

    const headers = new Headers({
      Accept: 'application/json',
    });

    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) {
        // Defense in depth: never mix Authorization bearer with browser session cookies.
        if (key.toLowerCase() === 'authorization') {
          continue;
        }
        headers.set(key, value);
      }
    }

    if (isUnsafe && this.#csrfToken) {
      headers.set('X-CSRF-Token', this.#csrfToken);
    }

    let bodyPayload: string | undefined;
    if (options.body !== undefined) {
      headers.set('Content-Type', 'application/json');
      bodyPayload = JSON.stringify(options.body);
    }

    const response = await this.#fetchImpl(this.#resolveUrl(path), {
      method,
      credentials: 'include',
      cache: 'no-store',
      headers,
      body: bodyPayload,
      signal: options.signal,
    });

    if (!response.ok) {
      const apiError = await this.#buildApiError(response);
      if (apiError.isUnauthorized) {
        this.#handleUnauthorized(apiError);
      }
      throw apiError;
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const data = (await this.#safeParseBody(response)) as T;
    if (method === 'GET' && options.cacheKey) {
      this.#queryCache.set(options.cacheKey, data);
    }
    return data;
  }

  get<T>(path: string, options: Omit<ApiRequestOptions, 'method' | 'body'> = {}): Promise<T> {
    return this.request<T>(path, { ...options, method: 'GET' });
  }

  post<T>(
    path: string,
    body?: unknown,
    options: Omit<ApiRequestOptions, 'method' | 'body'> = {}
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: 'POST', body });
  }

  put<T>(
    path: string,
    body?: unknown,
    options: Omit<ApiRequestOptions, 'method' | 'body'> = {}
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: 'PUT', body });
  }

  patch<T>(
    path: string,
    body?: unknown,
    options: Omit<ApiRequestOptions, 'method' | 'body'> = {}
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: 'PATCH', body });
  }

  delete<T>(
    path: string,
    body?: unknown,
    options: Omit<ApiRequestOptions, 'method' | 'body'> = {}
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: 'DELETE', body });
  }

  #resolveUrl(path: string): string {
    if (path.startsWith('http://') || path.startsWith('https://')) {
      return path;
    }
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return `${this.#baseUrl}${normalizedPath}`;
  }

  #handleUnauthorized(error: ApiError): void {
    this.purgeSensitiveState();
    for (const listener of this.#unauthorizedListeners) {
      try {
        listener(error);
      } catch {
        // Ignore subscriber failures during session teardown.
      }
    }
  }

  async #safeParseBody(response: Response): Promise<unknown> {
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('application/x-ndjson') || contentType.startsWith('text/')) {
      try {
        return await response.text();
      } catch {
        return undefined;
      }
    }
    return this.#safeParseJson(response);
  }

  async #safeParseJson(response: Response): Promise<unknown> {
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return undefined;
    }
    try {
      return await response.json();
    } catch {
      return undefined;
    }
  }

  async #buildApiError(response: Response): Promise<ApiError> {
    const parsed = await this.#safeParseJson(response);
    let details: Record<string, unknown> | undefined;
    if (isRecord(parsed)) {
      if (isRecord(parsed.details)) {
        details = { ...parsed.details };
      }
      if (typeof parsed.approvalAvailable === 'boolean') {
        details = { ...(details ?? {}), approvalAvailable: parsed.approvalAvailable };
      }
    }
    const payload: ApiErrorPayload | null = isRecord(parsed)
      ? {
          error: readString(parsed, 'error'),
          code: readString(parsed, 'code'),
          message: readString(parsed, 'message'),
          retryAfterSeconds:
            typeof parsed.retryAfterSeconds === 'number' ? parsed.retryAfterSeconds : undefined,
          correlationId: readString(parsed, 'correlationId') ?? readString(parsed, 'requestId'),
          details,
        }
      : null;

    const code = payload?.code ?? payload?.error ?? defaultCodeForStatus(response.status);
    const message = payload?.message ?? defaultMessageForStatus(response.status);
    const correlationId =
      payload?.correlationId ??
      response.headers.get('x-correlation-id') ??
      response.headers.get('x-request-id') ??
      undefined;
    const retryAfterSeconds = parseRetryAfterSeconds(response, payload);

    return new ApiError({
      status: response.status,
      code,
      message,
      retryAfterSeconds,
      correlationId,
      details: payload?.details,
    });
  }
}

export function createApiClient(config: ApiClientConfig = {}): ApiClient {
  return new ApiClient(config);
}

export const defaultApiClient = createApiClient();
