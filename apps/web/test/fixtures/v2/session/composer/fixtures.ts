import {
  AttachmentRefSchema,
  DriverInfoSchema,
  EditQueuedPromptRequestSchema,
  ReorderQueuedPromptsRequestSchema,
  PromptRequestSchema,
  queuedPrompts,
  type CommandAccepted,
  type DriverInfo,
} from '@app/protocol';
import {
  chatDriversRequiringModel,
  longChatPrompt,
  unconfiguredChatDrivers,
} from '../../chat/data.ts';
import type { FixtureContribution } from '../../contracts.ts';
import { error, json, noContent } from '../../responses.ts';
import { fixtureId } from '../../shared/ids.ts';
import { CREATED_SESSION_ID } from '../mutations.ts';
import { sessionEndpoint } from '../route.ts';
import { drivers, uploadedAttachment } from './catalog.ts';
import { composerSessions, queuedAttachment } from './data.ts';

declare module '../../contracts.ts' {
  interface MockApiOptions {
    /** Scoped driver catalog returned to chat and task pickers. */
    driverCatalog?: readonly DriverInfo[];
    /** Chat catalog scenario for the new session page. */
    chatCatalog?: 'unconfigured' | 'error' | 'requires-model';
    /** `usage_limit`: sending a prompt is refused on a daily agent account limit. */
    promptRefusal?: 'usage_limit';
  }
}

/** The server's refusal of a prompt over the Team API key's daily limit. */
const usageLimitRefusal = {
  statusCode: 429,
  error: 'Too Many Requests',
  message:
    'The agent account "Team API key" daily token limit (1,000,000) has been reached. It resets at 2026-12-12 00:00 UTC.',
  code: 'budget_exhausted',
  scope: 'agent_account',
  scopeId: fixtureId(25, 3),
  label: 'Team API key',
  window: 'day',
  unit: 'tokens',
  limit: 1_000_000,
  resetsAt: '2026-12-12T00:00:00Z',
};

const promptsRoute = sessionEndpoint('POST', /\/(?:prompts|cancel)/, () =>
  json(202, {
    commandId: fixtureId(4, 99),
    mayBeCancelledOnStop: true,
  } satisfies CommandAccepted),
);

export default {
  samples: [
    {
      name: 'unconfigured chat drivers',
      schema: DriverInfoSchema.array(),
      value: unconfiguredChatDrivers,
    },
    {
      name: 'chat drivers requiring model selection',
      schema: DriverInfoSchema.array(),
      value: chatDriversRequiringModel,
    },
    {
      name: 'long chat prompt',
      schema: PromptRequestSchema,
      value: { text: longChatPrompt, attachmentIds: [] },
    },
    { name: 'drivers', schema: DriverInfoSchema.array(), value: drivers },
    { name: 'queued attachment', schema: AttachmentRefSchema, value: queuedAttachment },
    { name: 'uploaded attachment', schema: AttachmentRefSchema, value: uploadedAttachment },
  ],
  sessionStreams: () =>
    Object.fromEntries(
      composerSessions.map(({ detail, events }) => [
        detail.id,
        { status: detail, events: [...events] },
      ]),
    ),
  routes: [
    {
      method: 'GET',
      path: /^\/api\/(?:projects\/[^/]+\/)?drivers$/,
      respond: (_request, { chatCatalog, driverCatalog }) => {
        if (chatCatalog === 'error') return error(503, 'Unavailable', 'Could not load agents');
        if (chatCatalog === 'unconfigured') return json(200, unconfiguredChatDrivers);
        if (chatCatalog === 'requires-model') return json(200, chatDriversRequiringModel);
        return json(200, driverCatalog ?? drivers);
      },
    },
    { method: 'POST', path: '/api/attachments', respond: () => json(201, uploadedAttachment) },
    // The mock keeps no uploads: any unsent attachment can be deleted.
    { method: 'DELETE', path: /^\/api\/attachments\/([^/]+)$/, respond: () => noContent() },
    {
      method: 'POST',
      path: `/api/sessions/${CREATED_SESSION_ID}/prompts`,
      respond: ({ body }) =>
        PromptRequestSchema.safeParse(body).success
          ? json(202, {
              commandId: fixtureId(4, 99),
              mayBeCancelledOnStop: true,
            } satisfies CommandAccepted)
          : error(400, 'Bad Request', 'Invalid first prompt'),
    },
    {
      ...promptsRoute,
      respond: (request, options, match) =>
        options.promptRefusal === 'usage_limit' && request.pathname.endsWith('/prompts')
          ? json(429, usageLimitRefusal)
          : promptsRoute.respond(request, options, match),
    },
    sessionEndpoint('POST', /\/config/, () =>
      json(202, {
        commandId: fixtureId(4, 97),
        mayBeCancelledOnStop: true,
      } satisfies CommandAccepted),
    ),
    sessionEndpoint('PATCH', /\/prompts\/([^/]+)/, (_session, { body }) =>
      EditQueuedPromptRequestSchema.safeParse(body).success
        ? json(202, {
            commandId: fixtureId(4, 95),
            mayBeCancelledOnStop: true,
          } satisfies CommandAccepted)
        : error(400, 'Bad Request', 'Invalid edit'),
    ),
    sessionEndpoint('PUT', /\/prompts\/order/, (_session, { body }) =>
      ReorderQueuedPromptsRequestSchema.safeParse(body).success
        ? json(202, {
            commandId: fixtureId(4, 94),
            mayBeCancelledOnStop: true,
          } satisfies CommandAccepted)
        : error(400, 'Bad Request', 'Invalid order'),
    ),
    sessionEndpoint('DELETE', /\/prompts\/(.*)/, (session, _request, match) => {
      // Like the server: 409 when the event log shows the prompt is not queued.
      const commandId = decodeURIComponent(match[2]!);
      if (!queuedPrompts(session.events).some((prompt) => prompt.commandId === commandId)) {
        return error(409, 'Conflict', 'Prompt is not queued');
      }
      return json(202, {
        commandId: fixtureId(4, 96),
        mayBeCancelledOnStop: true,
      } satisfies CommandAccepted);
    }),
  ],
} satisfies FixtureContribution;
