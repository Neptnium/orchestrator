import {
  ApiErrorSchema,
  AttachmentRefSchema,
  CommandAcceptedSchema,
  SessionDetailSchema,
  SessionEventSchema,
  SessionSummarySchema,
  queuedPrompts,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { latestModelReport } from '../../../../../src/features/session/composer/catalog';
import {
  foldSettings,
  settingsOfSession,
} from '../../../../../src/features/session/composer/settings';
import type { MockResponse } from '../../contracts';
import { mockApiResponse } from '../../mock-api';
import { fixtureId } from '../../shared/ids';
import { workers } from '../../shared/sessions';
import { sessionStreams } from '../../streams';
import { uploadedAttachment } from './catalog';
import { composerSessionBySlug, composerSessions, queuedAttachment } from './data';

/**
 * Calls the mock API.
 *
 * @param method - HTTP method.
 * @param url - Path and query.
 * @param authenticated - Whether the user is logged in.
 * @returns The answer.
 */
function call(
  method: string,
  url: string,
  authenticated = true,
  requestBody?: unknown,
): MockResponse {
  const parsed = new URL(url, 'http://localhost');
  return mockApiResponse(
    { method, pathname: parsed.pathname, searchParams: parsed.searchParams, body: requestBody },
    { authenticated },
  );
}

/**
 * Decodes a JSON answer.
 *
 * @param response - The answer.
 * @returns The body.
 */
function body(response: MockResponse): unknown {
  return JSON.parse(response.body);
}

describe('composer fixtures', () => {
  it('queue two prompts behind a running turn, the second with a file', () => {
    const { detail, events } = composerSessionBySlug('composer-queued');
    expect(detail.status).toBe('running');
    const queue = queuedPrompts(events);
    expect(queue.map((prompt) => prompt.text)).toEqual([
      'Ajoute aussi un indice sur la latitude dans le README.',
      expect.stringContaining('Puis vérifie la trace GPX jointe'),
    ]);
    expect(queue[1]?.attachments).toEqual([queuedAttachment]);
    AttachmentRefSchema.parse(queuedAttachment);
  });

  it('carry the settings, the reported models and an automatic decision in their events', () => {
    const queued = composerSessionBySlug('composer-queued');
    expect(foldSettings(queued.events, settingsOfSession(undefined))).toEqual({
      model: 'opus-5.5',
      effort: 'xhigh',
      approvalMode: 'auto',
      agentOptions: { fastMode: true, autoCompactWindow: '500k' },
    });
    expect(settingsOfSession(queued.detail)).toEqual({
      model: 'opus-5.5',
      effort: 'xhigh',
      approvalMode: 'auto',
      agentOptions: { fastMode: true, autoCompactWindow: '500k' },
    });
    expect(latestModelReport(queued.events, 'claude-code')?.models.map((m) => m.label)).toEqual([
      'Fable 5.2',
      'Opus 5.5',
      'Opus 5.5 (1M context)',
      'Sonnet 5.5',
    ]);
    const automatic = queued.events.find(
      (event) => event.type === 'permission.resolved' && event.payload.source === 'approval_mode',
    );
    expect(automatic).toBeDefined();

    const codex = composerSessionBySlug('composer-codex');
    expect(codex.detail).toMatchObject({ driver: 'codex', status: 'ready', model: 'gpt-6.2-sol' });
    expect(foldSettings(codex.events, settingsOfSession(undefined))).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'low',
      approvalMode: 'auto',
      agentOptions: {},
    });
  });

  it('are served by the mock API but not listed with the workers', () => {
    const streams = sessionStreams();
    for (const fixture of composerSessions) {
      expect(streams[fixture.detail.id]?.events).toEqual(fixture.events);
      const detail = call('GET', `/api/sessions/${fixture.detail.id}`);
      expect(SessionDetailSchema.parse(body(detail))).toEqual(fixture.detail);
      SessionEventSchema.array().parse(fixture.events);
    }
    const listed = SessionSummarySchema.array().parse(body(call('GET', '/api/sessions')));
    expect(listed).toHaveLength(workers.length);
  });

  it('answer the composer routes like the server', () => {
    const { detail, events } = composerSessionBySlug('composer-queued');
    const config = call('POST', `/api/sessions/${detail.id}/config`, true, { effort: 'low' });
    expect(config.status).toBe(202);
    CommandAcceptedSchema.parse(body(config));

    const queued = queuedPrompts(events)[0]!.commandId;
    const cancelled = call('DELETE', `/api/sessions/${detail.id}/prompts/${queued}`);
    expect(cancelled.status).toBe(202);
    CommandAcceptedSchema.parse(body(cancelled));
    // The first prompt's turn has started.
    const tooLate = call('DELETE', `/api/sessions/${detail.id}/prompts/${fixtureId(4, 2011)}`);
    expect(tooLate.status).toBe(409);
    ApiErrorSchema.parse(body(tooLate));

    const upload = call('POST', '/api/attachments');
    expect(upload.status).toBe(201);
    expect(AttachmentRefSchema.parse(body(upload))).toEqual(uploadedAttachment);
  });
});
