import {
  AttachmentRefSchema,
  DriverInfoSchema,
  queuedPrompts,
  type CommandAccepted,
  type DriverInfo,
} from '@app/protocol';
import type { FixtureContribution } from '../../contracts.ts';
import { error, json, noContent } from '../../responses.ts';
import { fixtureId } from '../../shared/ids.ts';
import { sessionEndpoint } from '../route.ts';
import { drivers, uploadedAttachment } from './catalog.ts';
import { composerSessions, queuedAttachment } from './data.ts';

declare module '../../contracts.ts' {
  interface MockApiOptions {
    /** Scoped driver catalog returned to chat and task pickers. */
    driverCatalog?: readonly DriverInfo[];
  }
}

export default {
  samples: [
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
      respond: (_request, options) => json(200, options.driverCatalog ?? drivers),
    },
    { method: 'POST', path: '/api/attachments', respond: () => json(201, uploadedAttachment) },
    // The mock keeps no uploads: any unsent attachment can be deleted.
    { method: 'DELETE', path: /^\/api\/attachments\/([^/]+)$/, respond: () => noContent() },
    sessionEndpoint('POST', /\/(?:prompts|cancel)/, () =>
      json(202, {
        commandId: fixtureId(4, 99),
        mayBeCancelledOnStop: true,
      } satisfies CommandAccepted),
    ),
    sessionEndpoint('POST', /\/config/, () =>
      json(202, {
        commandId: fixtureId(4, 97),
        mayBeCancelledOnStop: true,
      } satisfies CommandAccepted),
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
