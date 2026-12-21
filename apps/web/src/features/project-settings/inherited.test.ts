import { GIB, PolicySettingsSchema, type PolicySettings } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { inheritedSandboxSize } from './inherited';

/**
 * An organization's policy response over instance tiers of 4/4/8 vCPU and
 * 4/4/8 GiB under a 16 vCPU, 32 GiB ceiling.
 *
 * @param policy - The organization's sandbox limits.
 * @param instance - The instance defaults' sandbox limits.
 * @returns The response.
 */
function settings(
  policy: Record<string, unknown>,
  instance: Record<string, unknown> = {},
): PolicySettings {
  return PolicySettingsSchema.parse({
    policy: { sandboxResources: policy },
    instanceDefaults: { sandboxResources: instance },
    sandboxResourceBounds: {
      ceiling: { cpus: 16, memoryBytes: 32 * GIB },
      inherited: {
        default: { cpus: 4, memoryBytes: 4 * GIB },
        autoApproveMax: { cpus: 4, memoryBytes: 4 * GIB },
        approvalMax: { cpus: 8, memoryBytes: 8 * GIB },
      },
    },
    affectedProjects: [],
  });
}

describe('inheritedSandboxSize', () => {
  it('caps each tier by the one above, as the server resolves them', () => {
    // The organization lowers only the automatic maximum: the starting size
    // the server applies follows it down.
    expect(inheritedSandboxSize(settings({ autoApproveMax: { cpus: 2 } })).tiers).toEqual({
      default: { cpus: 2, memoryBytes: 4 * GIB },
      autoApproveMax: { cpus: 2, memoryBytes: 4 * GIB },
      approvalMax: { cpus: 8, memoryBytes: 8 * GIB },
    });
    // Lowering the approval maximum carries down through both tiers below.
    expect(inheritedSandboxSize(settings({ approvalMax: { memoryBytes: 2 * GIB } })).tiers).toEqual(
      {
        default: { cpus: 4, memoryBytes: 2 * GIB },
        autoApproveMax: { cpus: 4, memoryBytes: 2 * GIB },
        approvalMax: { cpus: 8, memoryBytes: 2 * GIB },
      },
    );
  });

  it('never shows an organization tier above the instance tier it inherits', () => {
    expect(inheritedSandboxSize(settings({ default: { cpus: 6 } })).tiers.default.cpus).toBe(4);
  });

  it('takes the smallest disk and process caps of the two policies', () => {
    const size = inheritedSandboxSize(
      settings({ diskBytes: 40 * GIB, pidsLimit: 1024 }, { diskBytes: 20 * GIB, pidsLimit: 4096 }),
    );
    expect(size.diskBytes).toBe(20 * GIB);
    expect(size.pidsLimit).toBe(1024);
    expect(inheritedSandboxSize(settings({}, { pidsLimit: 512 })).pidsLimit).toBe(512);
    expect(inheritedSandboxSize(settings({})).diskBytes).toBeUndefined();
  });

  it('knows nothing without a policy, and only the organization values without bounds', () => {
    expect(inheritedSandboxSize(undefined)).toEqual({
      tiers: { default: {}, autoApproveMax: {}, approvalMax: {} },
    });
    const older = PolicySettingsSchema.parse({
      policy: { sandboxResources: { default: { cpus: 1 }, approvalMax: { cpus: 2 } } },
      instanceDefaults: {},
      affectedProjects: [],
    });
    expect(inheritedSandboxSize(older).tiers).toEqual({
      default: { cpus: 1 },
      autoApproveMax: {},
      approvalMax: { cpus: 2 },
    });
  });
});
