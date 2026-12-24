import { useEffect, useRef, useState } from 'react';
import { isApiError } from './client.js';
import type { ApprovalStatus, ApprovalStreamEvent, ApprovalStreamEventType } from './types.js';

const APPROVAL_STATUSES = new Set<ApprovalStatus>([
  'PENDING',
  'APPROVED',
  'DENIED',
  'EXPIRED',
  'CANCELLED',
]);

const APPROVAL_STREAM_EVENT_TYPES = new Set<ApprovalStreamEventType>([
  'REQUEST_SNAPSHOT',
  'REQUEST_CREATED',
  'REQUEST_APPROVED',
  'REQUEST_DENIED',
  'REQUEST_EXPIRED',
  'REQUEST_CANCELLED',
]);

export function parseApprovalStreamEvent(rawData: string): ApprovalStreamEvent | null {
  try {
    const parsed: unknown = JSON.parse(rawData);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.requestId !== 'string' ||
      typeof record.resourceId !== 'string' ||
      typeof record.action !== 'string' ||
      typeof record.requesterId !== 'string' ||
      typeof record.updatedAt !== 'string' ||
      typeof record.status !== 'string' ||
      typeof record.eventType !== 'string'
    ) {
      return null;
    }
    if (
      !APPROVAL_STATUSES.has(record.status as ApprovalStatus) ||
      !APPROVAL_STREAM_EVENT_TYPES.has(record.eventType as ApprovalStreamEventType)
    ) {
      return null;
    }
    return {
      eventType: record.eventType as ApprovalStreamEventType,
      requestId: record.requestId,
      resourceId: record.resourceId,
      status: record.status as ApprovalStatus,
      action: record.action,
      requesterId: record.requesterId,
      updatedAt: record.updatedAt,
    };
  } catch {
    return null;
  }
}

export type StreamConnectionState = 'idle' | 'connecting' | 'open' | 'polling' | 'closed';

export interface EventSourceLike {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener: (type: string, listener: (event: MessageEvent<string>) => void) => void;
  close: () => void;
}

export type EventSourceFactory = (
  url: string,
  init: { withCredentials: boolean }
) => EventSourceLike;

export interface EventStreamOptions<T> {
  url: string;
  enabled?: boolean;
  /** Optional named SSE event types to listen for in addition to default `message`. */
  eventNames?: readonly string[];
  parseEvent: (rawData: string, eventType: string) => T | null;
  onEvent: (event: T) => void;
  /** Fallback polling fetcher invoked when EventSource is unavailable or repeatedly fails. */
  poll?: (signal: AbortSignal) => Promise<void>;
  pollIntervalMs?: number;
  maxSseErrors?: number;
  isTerminalEvent?: (event: T) => boolean;
  onStateChange?: (state: StreamConnectionState) => void;
  eventSourceFactory?: EventSourceFactory;
}

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_MAX_SSE_ERRORS = 2;

function defaultEventSourceFactory(
  url: string,
  init: { withCredentials: boolean }
): EventSourceLike | null {
  if (typeof globalThis.EventSource !== 'function') {
    return null;
  }
  return new globalThis.EventSource(url, init) as unknown as EventSourceLike;
}

export class EventStreamController<T> {
  readonly #options: EventStreamOptions<T>;
  #source: EventSourceLike | null = null;
  #pollTimer: ReturnType<typeof setTimeout> | null = null;
  #pollAbort: AbortController | null = null;
  #consecutiveErrors = 0;
  #closed = false;
  #state: StreamConnectionState = 'idle';

  constructor(options: EventStreamOptions<T>) {
    this.#options = options;
  }

  get state(): StreamConnectionState {
    return this.#state;
  }

  start(): void {
    if (this.#closed) return;
    const factory = this.#options.eventSourceFactory;
    let source: EventSourceLike | null = null;
    try {
      source = factory
        ? factory(this.#options.url, { withCredentials: true })
        : defaultEventSourceFactory(this.#options.url, { withCredentials: true });
    } catch {
      source = null;
    }

    if (!source) {
      this.#transitionToPolling();
      return;
    }

    this.#source = source;
    this.#setState('connecting');

    source.onopen = () => {
      if (this.#closed) return;
      this.#consecutiveErrors = 0;
      this.#setState('open');
    };

    const handleFrame = (eventType: string) => (messageEvent: MessageEvent<string>) => {
      if (this.#closed || typeof messageEvent.data !== 'string') return;
      const parsed = this.#options.parseEvent(messageEvent.data, eventType);
      if (parsed === null) return;
      this.#options.onEvent(parsed);
      if (this.#options.isTerminalEvent?.(parsed)) {
        this.stop();
      }
    };

    source.onmessage = handleFrame('message');

    for (const name of this.#options.eventNames ?? []) {
      source.addEventListener(name, handleFrame(name));
    }

    source.onerror = () => {
      if (this.#closed) return;
      this.#consecutiveErrors += 1;
      const threshold = this.#options.maxSseErrors ?? DEFAULT_MAX_SSE_ERRORS;
      if (this.#consecutiveErrors >= threshold) {
        this.#closeSource();
        this.#transitionToPolling();
      }
    };
  }

  stop(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeSource();
    if (this.#pollTimer !== null) {
      clearTimeout(this.#pollTimer);
      this.#pollTimer = null;
    }
    this.#pollAbort?.abort();
    this.#pollAbort = null;
    this.#setState('closed');
  }

  #closeSource(): void {
    if (!this.#source) return;
    try {
      this.#source.close();
    } catch {
      // Ignore double-close errors.
    }
    this.#source = null;
  }

  #transitionToPolling(): void {
    if (this.#closed) return;
    if (!this.#options.poll) {
      this.#setState('closed');
      return;
    }
    this.#setState('polling');
    void this.#runPollTick();
  }

  async #runPollTick(): Promise<void> {
    if (this.#closed || !this.#options.poll) return;
    this.#pollAbort = new AbortController();
    try {
      await this.#options.poll(this.#pollAbort.signal);
    } catch (error: unknown) {
      // Stop polling immediately on 401 unauthorized; session was purged by ApiClient.
      if (isApiError(error) && error.isUnauthorized) {
        this.stop();
        return;
      }
    }
    if (this.#closed) return;
    const intervalMs = this.#options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#pollTimer = setTimeout(() => {
      void this.#runPollTick();
    }, intervalMs);
  }

  #setState(next: StreamConnectionState): void {
    if (this.#state === next) return;
    this.#state = next;
    this.#options.onStateChange?.(next);
  }
}

export function useEventStream<T>(
  options: Omit<EventStreamOptions<T>, 'onStateChange'>
): StreamConnectionState {
  const [state, setState] = useState<StreamConnectionState>(
    options.enabled === false ? 'idle' : 'connecting'
  );
  const callbacksRef = useRef({
    parseEvent: options.parseEvent,
    onEvent: options.onEvent,
    poll: options.poll,
    isTerminalEvent: options.isTerminalEvent,
  });

  callbacksRef.current = {
    parseEvent: options.parseEvent,
    onEvent: options.onEvent,
    poll: options.poll,
    isTerminalEvent: options.isTerminalEvent,
  };

  const eventNamesKey = (options.eventNames ?? []).join(',');

  useEffect(() => {
    if (options.enabled === false) {
      setState('idle');
      return;
    }

    const controller = new EventStreamController<T>({
      url: options.url,
      eventNames: options.eventNames,
      pollIntervalMs: options.pollIntervalMs,
      maxSseErrors: options.maxSseErrors,
      eventSourceFactory: options.eventSourceFactory,
      parseEvent: (raw, type) => callbacksRef.current.parseEvent(raw, type),
      onEvent: (evt) => callbacksRef.current.onEvent(evt),
      poll: callbacksRef.current.poll
        ? (signal) => callbacksRef.current.poll?.(signal) ?? Promise.resolve()
        : undefined,
      isTerminalEvent: (evt) => callbacksRef.current.isTerminalEvent?.(evt) ?? false,
      onStateChange: setState,
    });

    controller.start();
    return () => {
      controller.stop();
    };
  }, [
    options.url,
    options.enabled,
    options.pollIntervalMs,
    options.maxSseErrors,
    options.eventSourceFactory,
    eventNamesKey,
  ]);

  return state;
}
