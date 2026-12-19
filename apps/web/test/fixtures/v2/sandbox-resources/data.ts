import {
  GIB,
  PolicySettingsSchema,
  ResourceRequestSchema,
  SessionDetailSchema,
  type PolicySettings,
  type ResourceRequest,
  type SessionDetail,
} from '@app/protocol';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../shared/ids.ts';
import { sessionDetail, sessionEvents, workerBySlug } from '../shared/sessions.ts';

/** Installation ceiling of the fixtures: `ORCH_SANDBOX_RESOURCE_MAX`. */
export const resourceCeiling = { cpus: 16, memoryBytes: 32 * GIB };

/** Tiers recorded on the fixture requests. */
export const requestTiers = {
  autoApproveMax: { cpus: 4, memoryBytes: 8 * GIB },
  approvalMax: { cpus: 8, memoryBytes: 16 * GIB },
};

/** Instance policy page with every tier set and the environment's defaults inherited. */
export const instanceTierPolicy: PolicySettings = PolicySettingsSchema.parse({
  policy: {
    sandboxResources: {
      default: { cpus: 2, memoryBytes: 4 * GIB },
      autoApproveMax: requestTiers.autoApproveMax,
      approvalMax: requestTiers.approvalMax,
      pidsLimit: 4096,
    },
  },
  instanceDefaults: {},
  sandboxResourceBounds: {
    ceiling: resourceCeiling,
    inherited: {
      default: { cpus: 2, memoryBytes: 2 * GIB },
      autoApproveMax: { cpus: 2, memoryBytes: 2 * GIB },
      approvalMax: resourceCeiling,
    },
  },
  affectedProjects: [],
});

/** Instance policy page before any tier is set. */
export const instanceEmptyPolicy: PolicySettings = PolicySettingsSchema.parse({
  ...instanceTierPolicy,
  policy: {},
});

const worker = workerBySlug('elf-run');
const lastSeq = worker.summary.lastSeq;

/** A request waiting for a human, with the tiers in force. */
export const pendingResourceRequest: ResourceRequest = ResourceRequestSchema.parse({
  id: fixtureId(6, 1),
  limits: { cpus: 6, memoryBytes: 12 * GIB },
  tiers: requestTiers,
  reason: 'The integration suite compiles three services in parallel.',
  state: 'pending',
  message: null,
  afterSeq: lastSeq,
  createdAt: fixtureTime(FIXTURE_NOW_MINUTES - 1),
  expiresAt: fixtureTime(FIXTURE_NOW_MINUTES + 4),
});

/** A request above the approval maximum. */
export const deniedResourceRequest: ResourceRequest = ResourceRequestSchema.parse({
  id: fixtureId(6, 2),
  limits: { cpus: 12, memoryBytes: 24 * GIB },
  tiers: requestTiers,
  reason: null,
  state: 'denied',
  message:
    'The request exceeds the approval maximum of 8 vCPU · 16 GiB, set by the instance policy.',
  afterSeq: lastSeq,
  createdAt: fixtureTime(FIXTURE_NOW_MINUTES - 3),
  expiresAt: fixtureTime(FIXTURE_NOW_MINUTES + 2),
});

/** A request recorded before tiers were stored. */
export const legacyResourceRequest: ResourceRequest = ResourceRequestSchema.parse({
  ...pendingResourceRequest,
  id: fixtureId(6, 3),
  tiers: null,
});

/** Id of the session that shows the resource request cards. */
export const RESOURCE_SESSION_ID = fixtureId(2, 900);

/** The elf-run worker with a denied and a pending request at the end of its timeline. */
export const resourceSession: SessionDetail = SessionDetailSchema.parse({
  ...sessionDetail(worker),
  id: RESOURCE_SESSION_ID,
  resourceRequests: [deniedResourceRequest, pendingResourceRequest],
});

/** Events of {@link resourceSession}. */
export const resourceSessionEvents = sessionEvents(worker);
