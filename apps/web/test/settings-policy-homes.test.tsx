// @vitest-environment jsdom
import { OrganizationPolicySchema } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  POLICY_FIELD_HOMES,
  policyFieldHomes,
} from '../src/features/instance-settings/policy-homes';
import { renderApp, waitFor } from './app';
import { cleanup } from './dom';
import { organizationAccount, team } from './fixtures/v2/organizations/data';
import { json } from './fixtures/v2/responses';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const CONTROLS = 'input, select, textarea, [role="switch"]';

/**
 * A form control's accessible name: its `aria-labelledby` text, its
 * `aria-label`, or the text of its label.
 * @param control - The control.
 * @returns The name, trimmed.
 */
function accessibleName(control: HTMLElement): string {
  const labelledBy = control.getAttribute('aria-labelledby');
  if (labelledBy !== null) {
    return labelledBy
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
      .trim();
  }
  const label = control.getAttribute('aria-label');
  if (label !== null) return label;
  const labels =
    'labels' in control ? (control.labels as NodeListOf<HTMLLabelElement> | null) : null;
  return Array.from(labels ?? [], (element) => element.textContent)
    .join(' ')
    .trim();
}

/**
 * The enabled controls whose name starts with a label, on the open page.
 * @param name - The start of the accessible name.
 * @param scope - A selector the controls are inside, if any.
 * @returns The controls.
 */
function controls(name: string, scope = ''): HTMLElement[] {
  const within = CONTROLS.split(', ')
    .map((control) => `main ${scope} ${control}`)
    .join(', ');
  return Array.from(document.querySelectorAll<HTMLElement>(within)).filter(
    (control) =>
      accessibleName(control).startsWith(name) &&
      !(control as HTMLInputElement).disabled &&
      control.closest('fieldset:disabled') === null,
  );
}

const fields = Object.keys(OrganizationPolicySchema.shape) as (keyof typeof POLICY_FIELD_HOMES)[];
const homes = fields.flatMap((field) =>
  policyFieldHomes(field).map((home) => ({ field, ...home })),
);
const pages = [...new Set(homes.map(({ path }) => path))];

describe('no policy field lost in the regrouping', () => {
  it('gives every field of the organization policy a settings page', () => {
    expect(fields.length).toBeGreaterThan(10);
    for (const field of fields) expect(POLICY_FIELD_HOMES[field], field).toBeDefined();
    // Nothing is listed that the policy does not have.
    expect(Object.keys(POLICY_FIELD_HOMES).sort()).toEqual([...fields].sort());
  });

  it.each(pages)(
    'edits its fields on %s, for an owner who administers the instance',
    async (path) => {
      const red = { id: '00000000-0000-4000-8000-0000000000b1', name: 'Red team' };
      await renderApp({
        route: path,
        mock: { organizationAccount: organizationAccount('owner', true) },
        respond: ({ method, pathname }) => {
          if (pathname === `/api/organizations/${team.id}/teams`) {
            return json(200, { canManage: true, teams: [{ ...red, members: [], grants: [] }] });
          }
          if (pathname === `/api/organizations/${team.id}/policies` && method === 'GET') {
            return json(200, { policy: {}, instanceDefaults: {}, affectedProjects: [] });
          }
          return undefined;
        },
      });
      for (const { field, control, scope } of homes.filter((home) => home.path === path)) {
        const found = await waitFor(() =>
          controls(control, scope).length > 0 ? true : null,
        ).catch(() => false);
        expect(found, `${field}: "${control}" on ${path}`).toBe(true);
      }
    },
  );
});
