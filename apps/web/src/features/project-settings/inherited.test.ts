import { GIB, PolicySettingsSchema, type PolicySettings } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { inheritedSandboxSize } from './inherited';

/**
 * An organization's policy response over an installation starting at 4 vCPU
 * and 4 GiB under a 16 vCPU, 32 GiB server limit.
 *
 * @param policy - The organization's sandbox limits.
 * @returns The response.
 */
function settings(policy: Record<string, unknown>): PolicySettings {
  return PolicySettingsSchema.parse({
    policy: { sandboxResources: policy },
    instanceDefaults: {},
    sandboxResourceBounds: {
      ceiling: { cpus: 16, memoryBytes: 32 * GIB },
      inherited: {
        default: { cpus: 4, memoryBytes: 4 * GIB },
        autoApproveMax: { cpus: 4, memoryBytes: 4 * GIB },
        approvalMax: { cpus: 16, memoryBytes: 32 * GIB },
      },
    },
    affectedProjects: [],
  });
}

describe('inheritedSandboxSize', () => {
  it("gives the installation's tiers when the policy sets none", () => {
    expect(inheritedSandboxSize(settings({})).tiers).toEqual({
      default: { cpus: 4, memoryBytes: 4 * GIB },
      autoApproveMax: { cpus: 4, memoryBytes: 4 * GIB },
      approvalMax: { cpus: 16, memoryBytes: 32 * GIB },
    });
  });

  it('caps each tier by the one above, as the server resolves them', () => {
    // The organization lowers only the automatic maximum: the starting size
    // the server applies follows it down.
    expect(inheritedSandboxSize(settings({ autoApproveMax: { cpus: 2 } })).tiers).toEqual({
      default: { cpus: 2, memoryBytes: 4 * GIB },
      autoApproveMax: { cpus: 2, memoryBytes: 4 * GIB },
      approvalMax: { cpus: 16, memoryBytes: 32 * GIB },
    });
    // Lowering the approval maximum carries down through both tiers below.
    expect(inheritedSandboxSize(settings({ approvalMax: { memoryBytes: 2 * GIB } })).tiers).toEqual(
      {
        default: { cpus: 4, memoryBytes: 2 * GIB },
        autoApproveMax: { cpus: 4, memoryBytes: 2 * GIB },
        approvalMax: { cpus: 16, memoryBytes: 2 * GIB },
      },
    );
  });

  it("raises the tiers above the installation's when the policy does, up to the server limit", () => {
    expect(inheritedSandboxSize(settings({ default: { cpus: 6 } })).tiers).toEqual({
      default: { cpus: 6, memoryBytes: 4 * GIB },
      autoApproveMax: { cpus: 6, memoryBytes: 4 * GIB },
      approvalMax: { cpus: 16, memoryBytes: 32 * GIB },
    });
    expect(
      inheritedSandboxSize(settings({ autoApproveMax: { cpus: 8 }, approvalMax: { cpus: 32 } }))
        .tiers.autoApproveMax.cpus,
    ).toBe(8);
    expect(
      inheritedSandboxSize(settings({ approvalMax: { cpus: 32 } })).tiers.approvalMax.cpus,
    ).toBe(16);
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
