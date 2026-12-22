import {
  AttachmentRefSchema,
  DriverInfoSchema,
  type AgentEffort,
  type DriverInfo,
} from '@app/protocol';
import { fixtureId, fixtureTime } from '../../shared/ids.ts';

/** Effort levels of the sample models (SPEC.md's picker: Default, Low … Xhigh). */
const EFFORTS: AgentEffort[] = ['low', 'medium', 'high', 'xhigh'];

/**
 * Drivers `GET /api/drivers` reports: every driver available, with the
 * models of SPEC.md's model picker (sample names, not real model ids).
 * Parsed, so `isDefault`, `supportedEfforts` and `modelsSource` take their
 * defaults where left out.
 */
export const drivers: DriverInfo[] = DriverInfoSchema.array().parse([
  {
    id: 'fake',
    available: true,
    reason: null,
    models: [{ id: 'scripted', label: 'Scripted', isDefault: true }],
  },
  {
    id: 'claude-code',
    available: true,
    reason: null,
    models: [
      {
        id: 'fable-5.2',
        label: 'Fable 5.2',
        supportedEfforts: EFFORTS,
        supportedOptions: { ultracode: true, autoCompactWindows: ['200k', '500k', '1m'] },
      },
      {
        id: 'opus-5.5',
        label: 'Opus 5.5',
        isDefault: true,
        supportedEfforts: EFFORTS,
        supportedOptions: {
          fastMode: true,
          ultracode: true,
          autoCompactWindows: ['200k', '500k', '1m'],
        },
      },
      { id: 'opus-5.5-1m', label: 'Opus 5.5 (1M context)', supportedEfforts: EFFORTS },
      { id: 'sonnet-5.5', label: 'Sonnet 5.5', supportedEfforts: EFFORTS },
    ],
  },
  {
    id: 'codex',
    available: true,
    reason: null,
    models: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', isDefault: true, supportedEfforts: EFFORTS },
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol',
        supportedEfforts: EFFORTS,
        supportedOptions: { fastMode: true },
      },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', supportedEfforts: EFFORTS },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', supportedEfforts: EFFORTS },
    ],
    modelsSource: 'reported',
  },
]);

/** Driver catalog with primary and secondary models and a newly reported primary model. */
export const refreshableDrivers = DriverInfoSchema.array().parse(
  drivers.map((driver) =>
    driver.id !== 'claude-code'
      ? driver
      : {
          ...driver,
          modelsSource: 'reported',
          modelsFetchedAt: fixtureTime(0),
          modelRefreshTargets: [
            { accountId: fixtureId(80, 1), label: 'Anthropic API key', organizationId: null },
          ],
          newModelExpirations: { 'fable-5.2': fixtureTime(1400) },
          models: [
            ...driver.models,
            { id: 'opus-older', label: 'Opus 4.8', featured: false },
            { id: 'sonnet-older', label: 'Sonnet 4.6', featured: false },
          ],
        },
  ),
);

/** The same models with no providers usable by the current user. */
export const disconnectedDrivers = DriverInfoSchema.array().parse(
  drivers.map((driver) => ({ ...driver, available: false, reason: 'No connected account' })),
);

/**
 * What `POST /api/attachments` answers, whatever the bytes: the mock keeps no
 * state and does not read the upload.
 */
export const uploadedAttachment = AttachmentRefSchema.parse({
  id: fixtureId(6, 2),
  name: 'capture-uart.txt',
  mediaType: 'text/plain',
  size: 2_048,
  sha256: '5f2b9c0e1d3a4b6c8e7f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d',
});
