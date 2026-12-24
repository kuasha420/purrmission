import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError } from './client.js';
import { EventStreamController, parseApprovalStreamEvent } from './sse.js';
import type { EventSourceLike, StreamConnectionState } from './sse.js';

class MockEventSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const current = this.listeners.get(type) ?? [];
    current.push(listener);
    this.listeners.set(type, current);
  }

  close(): void {
    this.closed = true;
  }

  emitOpen(): void {
    this.onopen?.(new Event('open'));
  }

  emitMessage(data: string): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  emitError(): void {
    this.onerror?.(new Event('error'));
  }
}

describe('EventStreamController SSE and polling fallback', () => {
  it('connects with credentials, delivers parsed events, and stops on terminal event', () => {
    const received: Array<{ id: string; status: string }> = [];
    const states: StreamConnectionState[] = [];
    let withCredentialsFlag = false;
    const mockSource = new MockEventSource();

    const controller = new EventStreamController<{ id: string; status: string }>({
      url: '/api/requests/req-1/stream',
      eventSourceFactory: (_url, init) => {
        withCredentialsFlag = init.withCredentials;
        return mockSource;
      },
      parseEvent: (raw) => JSON.parse(raw) as { id: string; status: string },
      onEvent: (evt) => received.push(evt),
      isTerminalEvent: (evt) => evt.status === 'APPROVED',
      onStateChange: (state) => states.push(state),
    });

    controller.start();
    mockSource.emitOpen();
    mockSource.emitMessage(JSON.stringify({ id: 'req-1', status: 'PENDING' }));
    mockSource.emitMessage(JSON.stringify({ id: 'req-1', status: 'APPROVED' }));

    assert.equal(withCredentialsFlag, true);
    assert.equal(received.length, 2);
    assert.equal(mockSource.closed, true);
    assert.deepEqual(states, ['connecting', 'open', 'closed']);
  });

  it('falls back to polling after repeated SSE errors and halts on 401', async () => {
    const states: StreamConnectionState[] = [];
    const mockSource = new MockEventSource();
    let pollCalls = 0;

    const controller = new EventStreamController<{ id: string }>({
      url: '/api/approvals/stream',
      maxSseErrors: 2,
      pollIntervalMs: 10,
      eventSourceFactory: () => mockSource,
      parseEvent: () => null,
      onEvent: () => {},
      poll: async () => {
        pollCalls += 1;
        if (pollCalls >= 2) {
          throw new ApiError({ status: 401, code: 'UNAUTHORIZED', message: 'Expired' });
        }
      },
      onStateChange: (state) => states.push(state),
    });

    controller.start();
    mockSource.emitError();
    assert.equal(controller.state, 'connecting');
    mockSource.emitError();

    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.equal(mockSource.closed, true);
    assert.equal(pollCalls, 2);
    assert.equal(controller.state, 'closed');
    assert.deepEqual(states, ['connecting', 'polling', 'closed']);
  });

  it('parses metadata-only approval stream frames and rejects malformed payloads', () => {
    const valid = parseApprovalStreamEvent(
      JSON.stringify({
        eventType: 'REQUEST_APPROVED',
        requestId: 'req-42',
        resourceId: 'res-9',
        status: 'APPROVED',
        action: 'secret.value.read',
        requesterId: '123456789012345678',
        updatedAt: '2026-12-24T18:30:00.000Z',
      })
    );
    assert.ok(valid);
    assert.equal(valid.eventType, 'REQUEST_APPROVED');
    assert.equal(valid.requestId, 'req-42');

    assert.equal(parseApprovalStreamEvent('not-json'), null);
    assert.equal(parseApprovalStreamEvent(JSON.stringify({ eventType: 'UNKNOWN' })), null);
  });
});
