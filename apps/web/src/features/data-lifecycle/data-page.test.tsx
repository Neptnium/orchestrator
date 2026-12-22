// @vitest-environment jsdom
import {
  INSTALLATION_DATA_SETTINGS_API_PATH,
  ORGANIZATION_DATA_SETTINGS_PATH,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click } from '../../../test/dom';
import type { MockApiOptions } from '../../../test/fixtures/v2';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';

const GIB = 1024 ** 3;
const retentionPath = `/api/organizations/${team.id}/data/retention`;

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function open(admin: boolean, mock: Partial<MockApiOptions> = {}) {
  return renderApp({
    route: ORGANIZATION_DATA_SETTINGS_PATH,
    mock: { organizationAccount: organizationAccount('owner', admin), ...mock },
  });
}

/** The inheritance line under a field. */
function line(label: string): string {
  const input = field<HTMLInputElement>(label);
  const id = input?.getAttribute('aria-describedby')?.split(' ')[0];
  return (id === undefined ? null : document.getElementById(id))?.textContent ?? '';
}

describe('Data page', () => {
  it('shows each period with the installation default it inherits or overrides', async () => {
    await open(false);
    await waitFor(() => field('Attachments (days)'));
    expect(line('Attachments (days)')).toContain('Installation default: 7 days.');
    expect(line('Attachments (days)')).toContain('Set by the instance administrator.');
    expect(line('Audit log (days)')).toContain('Overrides the installation default of 90 days.');
    expect(line('Usage (days)')).toContain('Installation default: 400 days.');
    expect(line('Files (days)')).toContain('Installation default: no limit.');
    expect(field<HTMLInputElement>('Session history (days)')?.value).toBe('30');
    // No hidden ceiling: the audit field takes any period.
    expect(field<HTMLInputElement>('Audit log (days)')?.max).toBe('36500');
    // The installation's settings are the instance administrator's.
    expect(hasText('Storage limits')).toBe(false);
    expect(hasText('Installation defaults')).toBe(false);
  });

  it('saves the periods changed and resets one to the installation default', async () => {
    const app = await open(false);
    const files = await waitFor(() => field<HTMLInputElement>('Files (days)'));
    typeInto(files, '90');
    click(button('Save retention'));
    await waitFor(() => hasText('Retention saved.'));
    expect(app.requests).toContainEqual({
      method: 'PUT',
      path: retentionPath,
      body: { sessions: 30, attachments: null, artifacts: 90, audit: 365, usage: null },
    });

    click(button('Reset audit log retention to the installation default'));
    await waitFor(() =>
      app.requests.some(
        ({ method, path, body }) =>
          method === 'PUT' &&
          path === retentionPath &&
          (body as { audit?: unknown }).audit === null,
      ),
    );
  });

  it('refuses a period out of range without sending it', async () => {
    const app = await open(false);
    const usage = await waitFor(() => field<HTMLInputElement>('Usage (days)'));
    typeInto(usage, '0');
    click(button('Save retention'));
    await waitFor(() => hasText('Enter whole days, from 1 to 36500.'));
    expect(usage.getAttribute('aria-invalid')).toBe('true');
    expect(app.requests.some(({ path }) => path === retentionPath)).toBe(false);
  });

  it('lets the instance administrator set the defaults and the storage limits', async () => {
    const app = await open(true);
    const store = await waitFor(() => field<HTMLInputElement>('All files (GiB)'));
    expect(store.value).toBe('20');
    expect(line('All files (GiB)')).toContain('Overrides the built-in default of 8 GiB.');
    expect(line('All files (GiB)')).toContain('Imported from ORCH_BLOB_MAX_STORE_BYTES.');
    expect(line('Audit log (days, 0 for no limit)')).toContain(
      'Imported from ORCH_AUDIT_RETENTION_DAYS.',
    );
    expect(line('Attachments (days)')).toContain('Set in Installation defaults');

    typeInto(store, '10');
    click(button('Save limits'));
    await waitFor(() => hasText('Saved.'));
    expect(app.requests).toContainEqual({
      method: 'PUT',
      path: INSTALLATION_DATA_SETTINGS_API_PATH,
      body: { 'data.fileStoreBytes': 10 * GIB },
    });

    click(button('Reset audit log to the built-in default'));
    await waitFor(() =>
      app.requests.some(
        ({ method, path, body }) =>
          method === 'PUT' &&
          path === INSTALLATION_DATA_SETTINGS_API_PATH &&
          (body as Record<string, unknown>)['data.auditRetentionDays'] === null,
      ),
    );
    await waitFor(() => field<HTMLInputElement>('Audit log (days, 0 for no limit)')?.value === '0');
  });

  it('shows a saved installation default as the inherited value at once', async () => {
    await open(true);
    const usage = await waitFor(() => field<HTMLInputElement>('Usage (days)'));
    expect(line('Usage (days)')).toContain('Installation default: 400 days.');
    // The defaults' Usage field comes after the organization's in the page.
    const defaults = [...document.querySelectorAll('label')]
      .filter((label) => label.textContent.trim() === 'Usage (days)')
      .map((label) => document.getElementById(label.htmlFor) as HTMLInputElement)
      .find((input) => input !== usage);
    if (defaults === undefined) throw new Error('No Usage default field');
    typeInto(defaults, '30');
    click(button('Save defaults'));
    await waitFor(() => line('Usage (days)').includes('Installation default: 30 days.'));
  });

  it('says when the settings cannot be read', async () => {
    await open(false, { dataLifecycle: 'error' });
    await waitFor(() => hasText('Data settings are unavailable'));
    expect(named('button', 'Save retention')).toBeNull();
  });
});
