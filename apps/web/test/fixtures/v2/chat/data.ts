import { DriverInfoSchema, PromptRequestSchema } from '@app/protocol';
import { drivers } from '../session/composer/catalog.ts';

/** Catalog of a fresh installation where no agent can start a session. */
export const unconfiguredChatDrivers = DriverInfoSchema.array().parse(
  drivers
    .filter(({ id }) => id !== 'fake')
    .map((driver) => ({ ...driver, available: false, reason: 'Connect an agent account' })),
);

/** Chat catalog whose available driver requires a specific model. */
export const chatDriversRequiringModel = DriverInfoSchema.array().parse(
  drivers
    .filter(({ id }) => id === 'codex')
    .map((driver) => ({ ...driver, explicitModelRequired: true })),
);

/** A long first message with a first line longer than the session name limit. */
export const longChatPrompt = PromptRequestSchema.parse({
  text: [
    'Help me plan the spring trail survey and turn the field notes into a checklist the volunteers can follow before their first visit.',
    ...Array.from({ length: 15 }, (_, index) => `Check point ${index + 1} for signs of erosion.`),
  ].join('\n'),
}).text;
