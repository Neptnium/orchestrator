import type { PolicyLayers } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { projectStartingSizeRefusals, resolveSandboxTiers } from './policy-checks.js';

const GIB = 1024 ** 3;

/** An installation starting at 2 vCPU and 2 GiB, up to 16 vCPU and 32 GiB. */
const installation = {
  cpus: 2,
  memoryBytes: 2 * GIB,
  resourceMax: { cpus: 16, memoryBytes: 32 * GIB },
};

/**
 * The workspace's policy: starting at 2 vCPU and 4 GiB, automatic maximum as given.
 *
 * @param auto - The automatic approval maximum.
 * @returns The layers.
 */
function workspace(auto: { cpus: number; memoryBytes: number }): PolicyLayers {
  return [
    {
      scope: 'organization',
      policy: {
        sandboxResources: {
          default: { cpus: 2, memoryBytes: 4 * GIB },
          autoApproveMax: auto,
          approvalMax: { cpus: 8, memoryBytes: 16 * GIB },
        },
      },
    },
  ];
}

const layers = workspace({ cpus: 4, memoryBytes: 8 * GIB });

describe("a project's starting size", () => {
  it("inherits the workspace's starting size when unset", () => {
    const { tiers, sources } = resolveSandboxTiers(layers, undefined, installation);
    expect(tiers.default).toEqual({ cpus: 2, memoryBytes: 4 * GIB });
    expect(sources.default).toEqual({ cpus: 'organization', memoryBytes: 'organization' });
  });

  it("replaces the workspace's starting size, lower or higher, leaving the maximums alone", () => {
    const lower = resolveSandboxTiers(layers, { default: { cpus: 1 } }, installation);
    expect(lower.tiers.default).toEqual({ cpus: 1, memoryBytes: 4 * GIB });
    expect(lower.sources.default.cpus).toBe('project');
    const higher = resolveSandboxTiers(
      layers,
      { default: { cpus: 4, memoryBytes: 6 * GIB } },
      installation,
    );
    expect(higher.tiers).toEqual({
      default: { cpus: 4, memoryBytes: 6 * GIB },
      autoApproveMax: { cpus: 4, memoryBytes: 8 * GIB },
      approvalMax: { cpus: 8, memoryBytes: 16 * GIB },
    });
    expect(higher.sources.default).toEqual({ cpus: 'project', memoryBytes: 'project' });
  });

  it('is clamped at the automatic maximum once the workspace lowers it', () => {
    const lowered = workspace({ cpus: 3, memoryBytes: 3 * GIB });
    const { tiers, sources } = resolveSandboxTiers(
      lowered,
      { default: { cpus: 4, memoryBytes: 6 * GIB } },
      installation,
    );
    expect(tiers.default).toEqual({ cpus: 3, memoryBytes: 3 * GIB });
    expect(sources.default).toEqual({ cpus: 'organization', memoryBytes: 'organization' });
  });

  it('accepts values up to the automatic maximum and refuses above it, naming it', () => {
    const size = { default: { cpus: 4, memoryBytes: 8 * GIB } };
    expect(projectStartingSizeRefusals(layers, size, undefined, installation)).toEqual([]);
    expect(
      projectStartingSizeRefusals(
        layers,
        { default: { cpus: 4.5, memoryBytes: 9 * GIB } },
        undefined,
        installation,
      ),
    ).toEqual([
      "A project's sandboxes can start with 4 vCPU of CPU at most (requested 4.5 vCPU): the automatic approval maximum, set in Settings › Sandboxes › Size.",
      "A project's sandboxes can start with 8 GiB of memory at most (requested 9 GiB): the automatic approval maximum, set in Settings › Sandboxes › Size.",
    ]);
  });

  it('keeps a stored value above a lowered maximum, refusing only a new one', () => {
    const lowered = workspace({ cpus: 3, memoryBytes: 3 * GIB });
    const stored = { default: { cpus: 4 } };
    expect(projectStartingSizeRefusals(lowered, stored, stored, installation)).toEqual([]);
    expect(
      projectStartingSizeRefusals(lowered, { default: { cpus: 3.5 } }, stored, installation),
    ).toHaveLength(1);
  });

  it('names a memory maximum a GiB field can save', () => {
    const odd = workspace({ cpus: 4, memoryBytes: Math.round(1.236 * GIB) });
    expect(
      projectStartingSizeRefusals(
        odd,
        { default: { memoryBytes: 2 * GIB } },
        undefined,
        installation,
      ),
    ).toEqual([
      "A project's sandboxes can start with 1.236 GiB of memory at most (requested 2 GiB): the automatic approval maximum, set in Settings › Sandboxes › Size.",
    ]);
  });

  it('names both memory amounts exactly, as a GiB field saves them', () => {
    const odd = workspace({ cpus: 4, memoryBytes: Math.round(1.2345678 * GIB) });
    expect(
      projectStartingSizeRefusals(
        odd,
        { default: { memoryBytes: Math.round(1.2349 * GIB) } },
        undefined,
        installation,
      ),
    ).toEqual([
      "A project's sandboxes can start with 1.2345678 GiB of memory at most (requested 1.2349 GiB): the automatic approval maximum, set in Settings › Sandboxes › Size.",
    ]);
    const tiny = workspace({ cpus: 4, memoryBytes: 1024 ** 2 });
    expect(
      projectStartingSizeRefusals(tiny, { default: { memoryBytes: GIB } }, undefined, installation),
    ).toEqual([
      "A project's sandboxes can start with 0.0009765625 GiB of memory at most (requested 1 GiB): the automatic approval maximum, set in Settings › Sandboxes › Size.",
    ]);
  });

  it('is never above the largest sandbox the server allows', () => {
    // No policy: the automatic maximum is the installation's starting size, under the ceiling.
    const small = { ...installation, resourceMax: { cpus: 2, memoryBytes: 2 * GIB } };
    expect(
      projectStartingSizeRefusals([], { default: { cpus: 3 } }, undefined, small),
    ).toHaveLength(1);
  });
});
