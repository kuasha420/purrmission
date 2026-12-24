import {
  createPawthyCorrelationContext,
  pawthyRequestHeaders,
  type PawthyCorrelationContext,
} from './correlation.js';

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export interface PawthyApiErrorInit {
  status?: number;
  code?: string;
  data?: unknown;
  retryAfter?: string;
  correlationId?: string;
  isTimeout?: boolean;
  isNetworkError?: boolean;
  cause?: unknown;
}

export class PawthyApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly data?: unknown;
  readonly retryAfter?: string;
  readonly correlationId?: string;
  readonly isTimeout: boolean;
  readonly isNetworkError: boolean;

  constructor(message: string, init: PawthyApiErrorInit = {}) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'PawthyApiError';
    this.status = init.status;
    this.code = init.code;
    this.data = init.data;
    this.retryAfter = init.retryAfter;
    this.correlationId = init.correlationId;
    this.isTimeout = Boolean(init.isTimeout);
    this.isNetworkError = Boolean(init.isNetworkError);
  }
}

export function isPawthyApiError(error: unknown): error is PawthyApiError {
  return error instanceof PawthyApiError;
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  body?: unknown;
  token?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  correlation?: PawthyCorrelationContext;
}

export interface ApiResponse<T> {
  status: number;
  data: T;
  headers: Headers;
  correlationId: string;
}

/**
 * Safely join an API base URL and path segments, encoding every dynamic segment.
 */
export function buildApiUrl(baseUrl: string, segments: readonly string[]): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const encodedPath = segments
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return encodedPath.length > 0 ? `${normalizedBase}/${encodedPath}` : normalizedBase;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === 'TimeoutError' || error.name === 'AbortError';
}

async function parseResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) {
    return undefined;
  }

  const rawText = await response.text();
  if (rawText.trim() === '') {
    return undefined;
  }

  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json') || /^[[{]/.test(rawText.trim())) {
    try {
      return JSON.parse(rawText) as unknown;
    } catch {
      return rawText;
    }
  }

  return rawText;
}

/**
 * Execute an HTTP request using native Node.js fetch with timeout and correlation propagation.
 */
export async function apiRequest<T = unknown>(
  url: string,
  options: ApiRequestOptions = {}
): Promise<ApiResponse<T>> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const correlation = options.correlation ?? createPawthyCorrelationContext();

  const baseHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers,
  };

  if (options.token) {
    baseHeaders.Authorization = `Bearer ${options.token}`;
  }

  let body: string | undefined;
  if (options.body !== undefined) {
    baseHeaders['Content-Type'] = baseHeaders['Content-Type'] ?? 'application/json';
    body = JSON.stringify(options.body);
  }

  const headers = pawthyRequestHeaders(correlation, baseHeaders);
  const requestCorrelationId = headers['x-correlation-id'];

  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error: unknown) {
    const timedOut = isTimeoutError(error);
    const message = timedOut
      ? `Request timed out after ${timeoutMs}ms`
      : error instanceof Error
        ? error.message
        : String(error);
    throw new PawthyApiError(message, {
      correlationId: requestCorrelationId,
      isTimeout: timedOut,
      isNetworkError: !timedOut,
      cause: error,
    });
  }

  const data = await parseResponseBody(response);
  const responseCorrelationId = response.headers.get('x-correlation-id') || requestCorrelationId;

  if (!response.ok) {
    const retryAfter = response.headers.get('retry-after') ?? undefined;
    let code: string | undefined;
    let message = `Request failed with status ${response.status}`;

    if (isPlainRecord(data)) {
      if (typeof data.error === 'string' && data.error.length > 0) {
        code = data.error;
      } else if (typeof data.code === 'string' && data.code.length > 0) {
        code = data.code;
      }

      if (typeof data.message === 'string' && data.message.length > 0) {
        message = data.message;
      } else if (typeof data.error === 'string' && data.error.length > 0) {
        message = data.error;
      }
    } else if (typeof data === 'string' && data.trim().length > 0) {
      message = data.trim();
    }

    throw new PawthyApiError(message, {
      status: response.status,
      code,
      data,
      retryAfter,
      correlationId: responseCorrelationId,
    });
  }

  return {
    status: response.status,
    data: data as T,
    headers: response.headers,
    correlationId: responseCorrelationId,
  };
}

export interface ApiStreamOptions {
  token?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  correlation?: PawthyCorrelationContext;
}

/**
 * Open a streaming GET request (e.g. Server-Sent Events) using native Node.js fetch
 * with Bearer authentication and correlation header propagation.
 */
export async function apiStream(url: string, options: ApiStreamOptions = {}): Promise<Response> {
  const correlation = options.correlation ?? createPawthyCorrelationContext();

  const baseHeaders: Record<string, string> = {
    Accept: 'text/event-stream',
    'Cache-Control': 'no-cache',
    ...options.headers,
  };

  if (options.token) {
    baseHeaders.Authorization = `Bearer ${options.token}`;
  }

  const headers = pawthyRequestHeaders(correlation, baseHeaders);

  return globalThis.fetch(url, {
    method: 'GET',
    headers,
    signal: options.signal,
  });
}

export const apiClient = {
  request: apiRequest,
  stream: apiStream,
  get<T = unknown>(
    url: string,
    options?: Omit<ApiRequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>> {
    return apiRequest<T>(url, { ...options, method: 'GET' });
  },
  post<T = unknown>(
    url: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>> {
    return apiRequest<T>(url, { ...options, method: 'POST', body });
  },
  put<T = unknown>(
    url: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>> {
    return apiRequest<T>(url, { ...options, method: 'PUT', body });
  },
  delete<T = unknown>(
    url: string,
    options?: Omit<ApiRequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>> {
    return apiRequest<T>(url, { ...options, method: 'DELETE' });
  },
};
