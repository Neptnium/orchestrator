import { describe, expect, it } from 'vitest';
import { OrganizationPolicySchema } from './organization-policies.js';
import { ProjectSettingsPatchSchema, ProjectSettingsSchema } from './project-settings.js';

describe('sandbox resource tiers', () => {
  const low = { sandboxResources: { approvalMax: { cpus: 0.05 } } };

  it('parses any stored approval maximum, including caps migrated below the wake floor', () => {
    expect(OrganizationPolicySchema.parse(low)).toEqual(low);
    expect(ProjectSettingsSchema.parse(low).sandboxResources).toEqual(low.sandboxResources);
  });

  it('refuses a project settings update below the wake floor', () => {
    const result = ProjectSettingsPatchSchema.safeParse(low);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({
      path: ['sandboxResources', 'approvalMax', 'cpus'],
      message: 'The approval maximum CPU must be at least 0.1 vCPU so resized sandboxes can wake.',
    });
    expect(
      ProjectSettingsPatchSchema.safeParse({
        sandboxResources: { approvalMax: { cpus: 0.1, memoryBytes: 64 * 1024 ** 2 } },
      }).success,
    ).toBe(true);
  });

  it('refuses tiers out of order in stored and written limits', () => {
    const disordered = { sandboxResources: { default: { cpus: 2 }, autoApproveMax: { cpus: 1 } } };
    expect(OrganizationPolicySchema.safeParse(disordered).success).toBe(false);
    expect(ProjectSettingsPatchSchema.safeParse(disordered).success).toBe(false);
  });
});
