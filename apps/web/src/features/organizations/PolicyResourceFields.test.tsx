// @vitest-environment jsdom
import { GIB } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, render } from '../../../test/dom';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { json } from '../../../test/fixtures/v2/responses';
import { tierPolicy } from '../../../test/fixtures/v2/sandbox-resources/data';
import { PolicyResourceFields, readResourceFields } from './PolicyResourceFields';

const bounds = tierPolicy.sandboxResourceBounds!;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function input(name: string): HTMLInputElement {
  const found = document.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  if (found === null) throw new Error(`Missing input ${name}`);
  return found;
}

function errorOf(name: string): string | undefined {
  const id = input(name).getAttribute('aria-describedby') ?? '';
  return id
    .split(' ')
    .map((part) => document.getElementById(part))
    .find((element) => element?.className.includes('text-red'))?.textContent;
}

describe('sandbox resource tiers', () => {
  it('shows three tiers with units, the ceiling and the inherited values', () => {
    render(<PolicyResourceFields scope="organization" bounds={bounds} />);
    for (const text of [
      'Default',
      'Automatic approval maximum',
      'Approval maximum',
      'An agent’s request up to this is granted with no human.',
      'Installation ceiling:',
      '16 vCPU · 32 GiB',
    ]) {
      expect(hasText(text)).toBe(true);
    }
    expect(document.querySelectorAll('[role="group"]')).toHaveLength(3);
    expect(input('approvalMax.cpus').placeholder).toBe('16');
    expect(input('default.memoryBytes').placeholder).toBe('2');
    expect(document.querySelector('label[for]')?.textContent).toBe('CPU (vCPU)');
  });

  it('shows the value a blank tier resolves to, as the server resolves it', () => {
    render(<PolicyResourceFields scope="organization" bounds={bounds} />);
    expect(input('autoApproveMax.cpus').placeholder).toBe('2');
    typeInto(input('default.cpus'), '4');
    expect(input('autoApproveMax.cpus').placeholder).toBe('4');
    expect(input('approvalMax.cpus').placeholder).toBe('16');
    // A default below the installation's starting value keeps the automatic maximum there.
    typeInto(input('default.cpus'), '1');
    expect(input('autoApproveMax.cpus').placeholder).toBe('2');
    typeInto(input('approvalMax.memoryBytes'), '1.5');
    expect(input('autoApproveMax.memoryBytes').placeholder).toBe('1.5');
    expect(input('default.memoryBytes').placeholder).toBe('1.5');
    cleanup();

    // A project inherits the organization's tiers.
    render(
      <PolicyResourceFields
        scope="project"
        bounds={{
          ...bounds,
          inherited: {
            default: { cpus: 2, memoryBytes: 4 * GIB },
            autoApproveMax: { cpus: 4, memoryBytes: 8 * GIB },
            approvalMax: { cpus: 8, memoryBytes: 16 * GIB },
          },
        }}
      />,
    );
    expect(input('autoApproveMax.cpus').placeholder).toBe('4');
    typeInto(input('approvalMax.cpus'), '3');
    expect(input('autoApproveMax.cpus').placeholder).toBe('3');
    expect(input('default.cpus').placeholder).toBe('2');
  });

  it('accepts 4 vCPU as the automatic maximum under a 4 vCPU installation ceiling', () => {
    // What started this work: the organization's field used to answer
    // "Above the instance value of 2 vCPU", the instance default.
    render(
      <PolicyResourceFields
        scope="organization"
        bounds={{
          ceiling: { cpus: 4, memoryBytes: 8 * GIB },
          inherited: {
            default: { cpus: 2, memoryBytes: 2 * GIB },
            autoApproveMax: { cpus: 2, memoryBytes: 2 * GIB },
            approvalMax: { cpus: 4, memoryBytes: 8 * GIB },
          },
        }}
      />,
    );
    expect(hasText('A value can go up to the installation ceiling.')).toBe(true);
    typeInto(input('autoApproveMax.cpus'), '4');
    expect(errorOf('autoApproveMax.cpus')).toBeUndefined();
    expect(input('autoApproveMax.cpus').validity.valid).toBe(true);
    typeInto(input('autoApproveMax.cpus'), '5');
    expect(errorOf('autoApproveMax.cpus')).toBe('Above the installation ceiling of 4 vCPU.');
    expect(input('autoApproveMax.cpus').validity.valid).toBe(false);
  });

  it('validates inline against the ceiling and the tier order', () => {
    render(<PolicyResourceFields scope="organization" bounds={bounds} />);
    typeInto(input('approvalMax.cpus'), '20');
    expect(errorOf('approvalMax.cpus')).toBe('Above the installation ceiling of 16 vCPU.');
    expect(input('approvalMax.cpus').validity.valid).toBe(false);
    // Above the installation's starting value, below its ceiling: accepted.
    typeInto(input('autoApproveMax.memoryBytes'), '9');
    expect(errorOf('autoApproveMax.memoryBytes')).toBeUndefined();
    typeInto(input('default.cpus'), '3');
    typeInto(input('autoApproveMax.cpus'), '2');
    expect(errorOf('autoApproveMax.cpus')).toBe('Must be at least the default (3 vCPU).');
    typeInto(input('autoApproveMax.cpus'), '-1');
    expect(errorOf('autoApproveMax.cpus')).toBe('Enter a positive number.');
    typeInto(input('autoApproveMax.cpus'), '4');
    typeInto(input('approvalMax.cpus'), '');
    expect(errorOf('autoApproveMax.cpus')).toBeUndefined();
    expect(errorOf('approvalMax.cpus')).toBeUndefined();
    expect(input('autoApproveMax.cpus').validity.valid).toBe(true);
  });

  it('reads GiB fields as bytes and leaves blank fields inherited', () => {
    const { container } = render(
      <form>
        <PolicyResourceFields
          limits={{ default: { cpus: 0.5 }, approvalMax: { memoryBytes: 6 * GIB } }}
        />
      </form>,
    );
    expect(hasText('Project values can only lower')).toBe(true);
    expect(input('default.cpus').value).toBe('0.5');
    expect(input('approvalMax.memoryBytes').value).toBe('6');
    typeInto(input('autoApproveMax.memoryBytes'), '1.5');
    typeInto(input('diskGiB'), '10');
    const form = container.querySelector('form')!;
    expect(readResourceFields(new FormData(form))).toEqual({
      default: { cpus: 0.5 },
      autoApproveMax: { memoryBytes: 1.5 * GIB },
      approvalMax: { memoryBytes: 6 * GIB },
      diskBytes: 10 * GIB,
    });
  });

  it('keeps saved memory and disk byte counts when the form is submitted unchanged', () => {
    const limits = {
      default: { memoryBytes: 1000 * 1024 ** 2 },
      autoApproveMax: { memoryBytes: 3 * GIB + 1 },
      approvalMax: { cpus: 1.5, memoryBytes: 123_456_789 },
      diskBytes: 1000 * 1024 ** 2 + 7,
    };
    const { container } = render(
      <form>
        <PolicyResourceFields limits={limits} />
      </form>,
    );
    expect(input('default.memoryBytes').value).toBe('0.9765625');
    expect(readResourceFields(new FormData(container.querySelector('form')!))).toEqual(limits);
  });

  it('saves the tiers from the Policies page', async () => {
    const path = `/api/organizations/${team.id}/policies`;
    const app = await renderApp({
      route: '/settings/organization/policies',
      mock: { organizationAccount: organizationAccount('owner', true) },
      respond: ({ pathname, method, body }) => {
        if (pathname !== path) return undefined;
        return json(200, method === 'PUT' ? { ...tierPolicy, policy: body } : tierPolicy);
      },
    });
    await waitFor(() => hasText('Installation ceiling:'));
    expect(hasText('Inherited instance defaults')).toBe(false);
    expect(input('autoApproveMax.cpus').value).toBe('4');
    typeInto(input('autoApproveMax.cpus'), '6');
    click(button('Save policies'));
    await waitFor(() => hasText('Policies saved.'));
    expect(app.requests).toContainEqual({
      method: 'PUT',
      path,
      body: expect.objectContaining({
        sandboxResources: {
          default: { cpus: 2, memoryBytes: 4 * GIB },
          autoApproveMax: { cpus: 6, memoryBytes: 8 * GIB },
          approvalMax: { cpus: 8, memoryBytes: 16 * GIB },
          pidsLimit: 4096,
        },
      }) as unknown,
    });
  });
});
