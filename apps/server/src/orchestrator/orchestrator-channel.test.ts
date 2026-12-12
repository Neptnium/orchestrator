import {
  MAX_ORCHESTRATOR_MESSAGE_LENGTH,
  MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT,
  type OrchestratorRequestMessage,
  type OrchestratorResponseMessage,
  OrchestratorResponseMessageSchema,
  type OrchestratorToolResult,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { OrchestratorChannel } from './orchestrator-channel.js';
import type { OrchestratorToolsService } from './orchestrator-tools.service.js';

const sandboxId = '3b4f6a1d-0000-4000-8000-000000000001';
const sessionId = '01900000-0000-7000-8000-000000002e70';
const ok: OrchestratorToolResult = {
  status: 'ok',
  response: { op: 'list_workers', workers: [], truncated: false },
};

let counter = 0;
function request(): OrchestratorRequestMessage {
  counter += 1;
  return {
    type: 'orchestrator.request',
    requestId: `5d1e0000-0000-4000-8000-${counter.toString().padStart(12, '0')}`,
    sessionId,
    request: { op: 'list_workers', includeArchived: false },
  };
}

/** A tools service whose requests end when the test says so. */
function fixture() {
  const waiting: { sandboxId: string; finish: (result: OrchestratorToolResult) => void }[] = [];
  const tools = {
    handle: (sandbox: string) =>
      new Promise<OrchestratorToolResult>((resolve) => {
        waiting.push({ sandboxId: sandbox, finish: resolve });
      }),
  } as unknown as OrchestratorToolsService;
  const sent: OrchestratorResponseMessage[] = [];
  return {
    channel: new OrchestratorChannel(tools, sandboxId),
    waiting,
    sent,
    send: (response: OrchestratorResponseMessage): void => {
      sent.push(OrchestratorResponseMessageSchema.parse(response));
    },
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('OrchestratorChannel', () => {
  it('serves requests for its own sandbox and answers each with its request id', async () => {
    const { channel, waiting, sent, send } = fixture();
    const message = request();
    channel.receive(message, send);
    expect(waiting.map((entry) => entry.sandboxId)).toEqual([sandboxId]);
    expect(sent).toEqual([]);
    waiting[0]?.finish(ok);
    await settle();
    expect(sent).toEqual([
      { type: 'orchestrator.response', requestId: message.requestId, sessionId, result: ok },
    ]);
  });

  it('answers busy at once beyond the limit, and frees a place when a request ends', async () => {
    const { channel, waiting, sent, send } = fixture();
    const messages = Array.from({ length: MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT + 1 }, request);
    for (const message of messages) channel.receive(message, send);
    expect(waiting).toHaveLength(MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      requestId: messages.at(-1)?.requestId,
      result: { status: 'error', error: { code: 'busy' } },
    });

    waiting[0]?.finish(ok);
    await settle();
    channel.receive(request(), send);
    expect(waiting).toHaveLength(MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT + 1);
    channel.receive(request(), send);
    expect(sent.at(-1)).toMatchObject({ result: { status: 'error', error: { code: 'busy' } } });
  });

  it('serves the creations of a connection one at a time, and nothing else behind them', async () => {
    const { channel, waiting, sent, send } = fixture();
    const creation = (): OrchestratorRequestMessage => ({
      ...request(),
      request: {
        op: 'create_worker',
        title: 'A task',
        name: null,
        prompt: 'Do the task.',
        driver: null,
        model: null,
        effort: null,
        approvalMode: null,
      },
    });
    const [first, second, third] = [creation(), creation(), creation()];
    channel.receive(first, send);
    channel.receive(second, send);
    channel.receive(third, send);
    await settle();
    // Only the first creation reached the service.
    expect(waiting).toHaveLength(1);
    // Another tool does not wait for the creations.
    const listing = request();
    channel.receive(listing, send);
    expect(waiting).toHaveLength(2);
    waiting[1]?.finish(ok);
    await settle();
    expect(sent.map((response) => response.requestId)).toEqual([listing.requestId]);

    // Each creation starts when the one before it ended, in arrival order.
    waiting[0]?.finish(ok);
    await settle();
    expect(waiting).toHaveLength(3);
    waiting[2]?.finish(ok);
    await settle();
    expect(waiting).toHaveLength(4);
    waiting[3]?.finish(ok);
    await settle();
    expect(sent.map((response) => response.requestId)).toEqual([
      listing.requestId,
      first.requestId,
      second.requestId,
      third.requestId,
    ]);
    // Waiting creations count as requests in progress.
    for (let index = 0; index < MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT; index++) {
      channel.receive(creation(), send);
    }
    channel.receive(request(), send);
    expect(sent.at(-1)).toMatchObject({ result: { status: 'error', error: { code: 'busy' } } });
  });

  it('frees the place of a request whose answer could not be written', async () => {
    const { channel, waiting, send } = fixture();
    const closed = (): void => {
      throw new Error('socket closed');
    };
    for (let index = 0; index < MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT; index++) {
      channel.receive(request(), closed);
    }
    for (const entry of waiting) entry.finish(ok);
    await settle();
    channel.receive(request(), send);
    expect(waiting).toHaveLength(MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT + 1);
  });

  describe('refuseInvalid', () => {
    const frame = (body: unknown, overrides: Record<string, unknown> = {}): string =>
      JSON.stringify({
        type: 'orchestrator.request',
        requestId: '5d1e0000-0000-4000-8000-0000000000a3',
        sessionId,
        request: body,
        ...overrides,
      });

    it('answers invalid_request to a request whose body does not parse', () => {
      const { channel, sent, send, waiting } = fixture();
      const text = 'x'.repeat(MAX_ORCHESTRATOR_MESSAGE_LENGTH + 1);
      const refused = channel.refuseInvalid(
        frame({ op: 'message_worker', workerSessionId: sessionId, text }),
        send,
      );
      expect(refused).toBe(true);
      expect(waiting).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        requestId: '5d1e0000-0000-4000-8000-0000000000a3',
        sessionId,
        result: { status: 'error', error: { code: 'invalid_request' } },
      });
      const message = sent[0]?.result.status === 'error' ? sent[0].result.error.message : '';
      // It names the field, never its value.
      expect(message).toContain('text');
      expect(message).not.toContain('xxx');
    });

    it.each([
      ['a tool that does not exist', { op: 'delete_worker', workerSessionId: sessionId }],
      [
        'a size out of range',
        { op: 'read_worker_output', workerSessionId: sessionId, maxChars: 0 },
      ],
      ['no body', undefined],
      ['a body that is not an object', 42],
    ])('answers %s', (_name, body) => {
      const { channel, sent, send } = fixture();
      expect(channel.refuseInvalid(frame(body), send)).toBe(true);
      expect(sent[0]?.result).toMatchObject({
        status: 'error',
        error: { code: 'invalid_request' },
      });
    });

    it.each([
      ['text that is not JSON', '{'],
      ['another message', JSON.stringify({ type: 'command.ack', commandId: 'nope' })],
      ['a request without a usable id', frame({ op: 'nope' }, { requestId: 'not-an-id' })],
      ['a request for a session that is not an id', frame({ op: 'nope' }, { sessionId: 7 })],
      // Valid as a whole: whatever made the frame fail, it is not this request.
      ['a request that parses', frame({ op: 'list_workers', includeArchived: true })],
    ])('leaves %s to the gateway', (_name, raw) => {
      const { channel, sent, send } = fixture();
      expect(channel.refuseInvalid(raw, send)).toBe(false);
      expect(sent).toEqual([]);
    });
  });
});
