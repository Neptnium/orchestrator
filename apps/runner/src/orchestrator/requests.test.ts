import { randomUUID } from 'node:crypto';
import {
  ORCHESTRATOR_REQUEST_TIMEOUT_MS,
  type OrchestratorRequestMessage,
  type OrchestratorToolResult,
} from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { OrchestratorRequests } from './requests.js';

const listed: OrchestratorToolResult = {
  status: 'ok',
  response: { op: 'list_workers', workers: [], truncated: false },
};

afterEach(() => {
  vi.useRealTimers();
});

it('bounds the wait, ignores late or cross-session answers and permits retry with the same ID', async () => {
  vi.useFakeTimers();
  const requests = new OrchestratorRequests();
  const send = vi.fn(() => true);
  const sessionId = randomUUID();
  const requestId = randomUUID();
  const message: OrchestratorRequestMessage = {
    type: 'orchestrator.request',
    sessionId,
    requestId,
    request: { op: 'list_workers', includeArchived: false },
  };
  const answer = requests.request(message, send);
  requests.receive({
    type: 'orchestrator.response',
    sessionId: randomUUID(),
    requestId,
    result: listed,
  });
  await vi.advanceTimersByTimeAsync(ORCHESTRATOR_REQUEST_TIMEOUT_MS);
  await expect(answer).resolves.toMatchObject({ status: 'error', error: { code: 'timeout' } });
  const reply = { type: 'orchestrator.response', sessionId, requestId, result: listed } as const;
  requests.receive(reply);
  const retried = requests.request(message, send);
  expect(requests.request(message, send)).toBe(retried);
  await expect(
    requests.request({ ...message, request: { op: 'list_workers', includeArchived: true } }, send),
  ).resolves.toMatchObject({
    status: 'error',
    error: { code: 'invalid_request' },
  });
  requests.receive(reply);
  await expect(retried).resolves.toEqual(listed);
  expect(send.mock.calls).toEqual([[message], [message]]);
});
