import { describe, expect, it } from 'vitest';
import { OrganizationPolicySchema } from './organization-policies.js';
import { formatSandboxMemoryGiB } from './resource-requests.js';
import { ProjectSettingsPatchSchema, ProjectSettingsSchema } from './project-settings.js';

describe('sandbox resource tiers', () => {
  const low = { sandboxResources: { approvalMax: { cpus: 0.05 } } };

  it('parses any stored approval maximum, including caps migrated below the wake floor', () => {
    expect(OrganizationPolicySchema.parse(low)).toEqual(low);
  });

  it('refuses tiers out of order in a policy', () => {
    const disordered = { sandboxResources: { default: { cpus: 2 }, autoApproveMax: { cpus: 1 } } };
    expect(OrganizationPolicySchema.safeParse(disordered).success).toBe(false);
  });
});

describe('project starting size', () => {
  const GIB = 1024 ** 3;

  it('stores and writes only the starting size', () => {
    const size = { sandboxResources: { default: { cpus: 6, memoryBytes: 3 * GIB } } };
    expect(ProjectSettingsSchema.parse(size).sandboxResources).toEqual(size.sandboxResources);
    expect(ProjectSettingsPatchSchema.parse(size).sandboxResources).toEqual(size.sandboxResources);
    expect(ProjectSettingsPatchSchema.parse({ sandboxResources: null }).sandboxResources).toBe(
      null,
    );
  });

  it('ignores the retired per-project fields in a stored project', () => {
    // A server of the previous version may still write them.
    const stored = {
      sandboxResources: {
        default: { cpus: 1 },
        autoApproveMax: { cpus: 2 },
        approvalMax: { cpus: 0.05 },
        diskBytes: 10 * GIB,
        pidsLimit: 256,
      },
    };
    expect(ProjectSettingsSchema.parse(stored).sandboxResources).toEqual({ default: { cpus: 1 } });
    expect(
      ProjectSettingsSchema.parse({ sandboxResources: { pidsLimit: 256 } }).sandboxResources,
    ).toEqual({});
    expect(ProjectSettingsSchema.parse({}).sandboxResources).toBeUndefined();
  });

  it.each([
    { approvalMax: { cpus: 4 } },
    { autoApproveMax: { cpus: 4 } },
    { diskBytes: 10 * GIB },
    { pidsLimit: 256 },
  ])('refuses a write of the retired field %o', (sandboxResources) => {
    expect(ProjectSettingsPatchSchema.safeParse({ sandboxResources }).success).toBe(false);
  });
});

describe('formatSandboxMemoryGiB', () => {
  const GIB = 1024 ** 3;
  // What a GiB field saves for its text.
  const saved = (text: string) => Math.round(Number(text.replace(' GiB', '')) * GIB);

  it.each([
    [8 * GIB, '8 GiB'],
    [Math.round(1.236 * GIB), '1.236 GiB'],
    [64 * 1024 ** 2, '0.0625 GiB'],
    [Math.round(1.2345678 * GIB), '1.2345678 GiB'],
    [Math.round(1.2349 * GIB), '1.2349 GiB'],
    [1024 ** 2, '0.0009765625 GiB'],
  ])('shows %d bytes as %s, which a GiB field saves as exactly that many bytes', (bytes, text) => {
    expect(formatSandboxMemoryGiB(bytes)).toBe(text);
    expect(saved(text)).toBe(bytes);
  });

  it('round-trips any byte count', () => {
    for (const bytes of [1, 7, 1023, GIB - 1, GIB + 1, 3 * GIB + 12345, 123_456_789_012]) {
      expect(saved(formatSandboxMemoryGiB(bytes))).toBe(bytes);
    }
  });
});
