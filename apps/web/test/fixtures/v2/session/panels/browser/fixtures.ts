import {
  BROWSER_ERROR_CODES,
  BROWSER_ERROR_HTTP_STATUS,
  BrowserApiErrorSchema,
  BrowserCommandSchema,
  BrowserViewerMessageSchema,
  SessionDetailSchema,
  foldSessionActivity,
  type EventPayloadInput,
  type SessionEventType,
  type BrowserErrorCode,
  type BrowserViewerMessage,
} from '@app/protocol';
import { makeEvent } from '../../../../../fixtures.ts';
import type { FixtureContribution, SessionStreamFixture } from '../../../contracts.ts';
import { json, noContent, noRoute } from '../../../responses.ts';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../../../shared/ids.ts';
import { sessionDetail, workerBySlug } from '../../../shared/sessions.ts';

declare module '../../../contracts.ts' {
  interface MockApiOptions {
    /** Browser command failure, if the scenario sends one. */
    browserCommandError?: BrowserErrorCode | 'not_configured';
  }
}

/** Address shown in the V2 sandbox browser mockup. */
export const BROWSER_URL = 'http://localhost:8080/challenges/speed-trap';
/** Title of the sample sandbox page. */
export const BROWSER_TITLE = 'cctf-2 · Challenges';
/** One screencast started by the mock server. */
export const BROWSER_STREAM_ID = fixtureId(24, 1);

/** Named histories for the Browser panel. */
export type BrowserScenario = 'open' | 'closed' | 'empty' | 'ended' | 'disconnected' | 'long';

const worker = workerBySlug('speed-trap');
const scenarios: readonly BrowserScenario[] = [
  'open',
  'closed',
  'empty',
  'ended',
  'disconnected',
  'long',
];

/**
 * Builds the browsing sequence and a session snapshot based on the shared Speed Trap worker.
 *
 * @param scenario - Browser history to replay.
 * @returns A validated session snapshot and its event log.
 */
export function browserFixture(scenario: BrowserScenario = 'open'): SessionStreamFixture {
  const detail = sessionDetail(worker);
  const events = [...worker.events];
  let seq = detail.lastSeq;
  const turnId = 't-1';
  const event = <T extends SessionEventType>(type: T, payload: EventPayloadInput<T>): void => {
    const added = makeEvent(++seq, type, payload);
    events.push({ ...added, ts: fixtureTime(FIXTURE_NOW_MINUTES - 3, seq - detail.lastSeq) });
  };
  const message = (messageId: string, text: string): void => {
    event('assistant.delta', { turnId, messageId, text });
  };
  const tool = (
    toolCallId: string,
    title: string,
    kind: 'fetch' | 'other' | 'execute' | 'read',
    name: string,
  ): void => {
    event('tool.call', { turnId, toolCallId, name, title, kind, input: {} });
    event('tool.result', { turnId, toolCallId, status: 'completed', output: '' });
  };

  event('user.message', {
    commandId: fixtureId(4, 2300),
    text: 'Cherche des idées de challenges à ajouter',
  });
  event('turn.started', { turnId });
  message(
    'read',
    'Je commence par charger les conventions du dépôt pour proposer des challenges, puis je regarde ce qui existe déjà.',
  );
  tool('read-guide', 'Read AGENTS.md', 'read', 'Read');
  tool('read-list', 'Read README.md', 'read', 'Read');
  message(
    'start',
    'Je lance la plateforme en local pour voir comment les challenges existants se présentent aux joueurs.',
  );
  tool('start-platform', 'Ran docker compose up -d', 'execute', 'Bash');

  if (scenario !== 'empty') {
    message(
      'open-browser',
      'J’ouvre le radar (speed-trap) : trois flags en chaîne, avec une limite d’essais sur la vitesse.',
    );
    event('browser.opened', { viewport: { width: 588, height: 783 } });
    event('browser.navigated', {
      url: 'http://localhost:8080/challenges/',
      title: BROWSER_TITLE,
      canGoBack: false,
      canGoForward: false,
      source: 'agent',
    });
    event('browser.agent_browsing', { active: true, turnId });
    event('browser.navigated', {
      url:
        scenario === 'long'
          ? `${BROWSER_URL}/${'following-the-radar-and-the-plate/'.repeat(12)}`
          : BROWSER_URL,
      title:
        scenario === 'long' ? `${BROWSER_TITLE} · ${'Speed Trap — '.repeat(24)}` : BROWSER_TITLE,
      canGoBack: true,
      canGoForward: false,
      source: 'agent',
    });
    tool('open-challenge', 'Opened localhost:8080/challenges/speed-trap', 'fetch', 'Browser');
    tool('click-speed', 'Clicked Speed Trap 2/3: The Speed', 'other', 'Browser');
    message(
      'report',
      'La carte du bloc 2 affiche bien les catégories OSINT et Multi, la consigne en français et le compteur « 3 attempts left » : la limite de la PR #95 est prise en compte. Je vérifie que le champ refuse un flag mal formé sans consommer d’essai.',
    );
  }
  if (scenario === 'closed') event('browser.closed', { reason: 'agent' });
  if (scenario === 'ended') event('session.stopped', { reason: 'user' });
  const { status, activity } = foldSessionActivity(events);
  return {
    status: SessionDetailSchema.parse({
      ...detail,
      id: fixtureId(23, scenarios.indexOf(scenario) + 1),
      title: 'Chercher des idées de challenges à ajouter',
      lastSeq: seq,
      status,
      activity,
      sandbox: { ...detail.sandbox, runnerConnected: scenario !== 'disconnected' },
    }),
    events,
  };
}

/**
 * Builds the viewer's protocol-validated ready message.
 *
 * @param sessionId - Session that owns the screencast.
 * @returns The control frame.
 */
export function browserReady(sessionId: string): BrowserViewerMessage {
  return BrowserViewerMessageSchema.parse({
    type: 'ready',
    sessionId,
    streamId: BROWSER_STREAM_ID,
  });
}

/**
 * Builds a protocol-validated viewer error.
 *
 * @param code - Viewer error to send.
 * @returns The control frame.
 */
export function browserViewerError(code: BrowserErrorCode): BrowserViewerMessage {
  return BrowserViewerMessageSchema.parse({
    type: 'error',
    code,
    message: `Browser request failed (${code}).`,
  });
}

function commandError(code: BrowserErrorCode) {
  return BrowserApiErrorSchema.parse({
    code,
    statusCode: BROWSER_ERROR_HTTP_STATUS[code],
    error: 'Browser request failed',
    message: `Browser request failed (${code}).`,
  });
}

export default {
  samples: [
    {
      name: 'browser viewer ready',
      schema: BrowserViewerMessageSchema,
      value: browserReady(browserFixture().status.id),
    },
    ...BROWSER_ERROR_CODES.flatMap((code) => [
      {
        name: `browser viewer ${code}`,
        schema: BrowserViewerMessageSchema,
        value: browserViewerError(code),
      },
      { name: `browser command ${code}`, schema: BrowserApiErrorSchema, value: commandError(code) },
    ]),
  ],
  sessionStreams: () =>
    Object.fromEntries(
      scenarios.map((scenario) => {
        const fixture = browserFixture(scenario);
        return [fixture.status.id, fixture];
      }),
    ),
  routes: [
    {
      method: 'POST',
      path: /^\/api\/sessions\/[^/]+\/browser\/commands$/,
      respond: (request, options) => {
        if (options.browserCommandError === 'not_configured') return noRoute(request);
        const code =
          options.browserCommandError ??
          (BrowserCommandSchema.safeParse(request.body).success ? null : 'invalid_request');
        return code === null
          ? noContent()
          : json(BROWSER_ERROR_HTTP_STATUS[code], commandError(code));
      },
    },
  ],
} satisfies FixtureContribution;
