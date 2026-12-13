// @vitest-environment jsdom
import { focusManager } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderAppOptions,
  type RenderedApp,
} from '../../../test/app';
import { cleanup, click, press } from '../../../test/dom';
import {
  environmentKeyMissing,
  environmentLimit,
  PASTED_ENV,
  settingsUrl,
} from '../../../test/fixtures/v2/project-settings/data.ts';
import {
  buttonNamed,
  missingKeySteps,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom.ts';
import { error, json } from '../../../test/fixtures/v2/responses.ts';
import { FIXTURE_NOW } from '../../../test/fixtures/v2/shared/ids.ts';
import { project } from '../../../test/fixtures/v2/shared/project.ts';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  focusManager.setFocused(undefined);
});

/** Path of cctf-2's environment routes. */
const ENV_PATH = `/api/projects/${project.id}/environment`;

/** A secret typed in the tests; it must never be kept anywhere. */
const SECRET = 'sk-test-9f8e7d6c5b4a';

/**
 * Opens the Environment tab.
 *
 * @param options - Other `renderApp` options.
 * @returns The app.
 */
async function openEnvironment(options: Partial<RenderAppOptions> = {}): Promise<RenderedApp> {
  const app = await renderApp({ route: settingsUrl('environment', '/'), ...options });
  await waitFor(() => settingsTitle() === 'Environment');
  // Loaded: the count shows, or the server said why there is no list.
  await waitFor(() => /\d variables?|does not store/.test(settingsDialog()?.textContent ?? ''));
  return app;
}

/**
 * A field of the open form by its label.
 *
 * @param label - The label's text.
 * @returns The field.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states what it selects, like querySelector<T>.
function formField<T extends HTMLInputElement | HTMLTextAreaElement>(label: string): T {
  const element = Array.from(settingsDialog()!.querySelectorAll('label')).find(
    (candidate) => candidate.textContent.trim() === label,
  );
  const found = document.getElementById(element?.getAttribute('for') ?? '');
  if (found === null) throw new Error(`No field "${label}"`);
  return found as T;
}

/**
 * Checks that a value is kept nowhere the app could leak it from: no field
 * or text of the page, no query or mutation of the query client, no
 * storage, no URL.
 *
 * @param app - The rendered app.
 * @param value - The secret.
 */
function expectForgotten(app: RenderedApp, value: string): void {
  const fields = Array.from(
    document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea'),
  );
  expect(fields.map((element) => element.value)).not.toContain(value);
  expect(document.body.innerHTML).not.toContain(value);
  const { queryClient } = app.router.options.context;
  const cached = JSON.stringify([
    queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.state.data),
    queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state.variables),
  ]);
  expect(cached).not.toContain(value);
  for (const storage of [localStorage, sessionStorage]) {
    const stored = Object.keys(storage).map((key) => `${key}=${storage.getItem(key) ?? ''}`);
    expect(stored.join('\n')).not.toContain(value);
  }
  expect(app.router.state.location.href).not.toContain(value);
}

describe('Environment tab', () => {
  it('lists the variables by name, set or not, with when they were saved', async () => {
    // Relative times ("Updated 18 hours ago") count from the fixtures' "now".
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIXTURE_NOW));
    await openEnvironment({ mock: { projectSettings: { environment: 'twelve' } } });
    await waitFor(() => hasText('12 variables'));
    const rows = Array.from(settingsDialog()!.querySelectorAll('ul[aria-label="Variables"] > li'));
    expect(rows.map((row) => row.querySelector('.mono')?.textContent)).toEqual([
      'DATABASE_URL',
      'GZCTF_ADMIN_PASSWORD',
      'GZCTF_CHALLENGE_UPLOAD_SERVICE_ACCOUNT_PRIVATE_KEY_PEM',
      'GZCTF_TOKEN',
      'GZCTF_URL',
      'MINIO_ACCESS_KEY',
      'MINIO_SECRET_KEY',
      'OPTIONAL_FLAG',
      'PLAYWRIGHT_BROWSERS_PATH',
      'REDIS_URL',
      'SENTRY_DSN',
      'SMTP_PASSWORD',
    ]);
    expect(rows[3]?.textContent).toContain('Value hidden');
    expect(rows[3]?.textContent).toContain('Updated 18 hours ago');
    expect(rows[7]?.textContent).toContain('Not set');
    expect(rows[2]?.querySelector('.mono')?.className).toContain('clip');
  });

  it('adds a variable, sending the value once and keeping it nowhere', async () => {
    let release = (): void => undefined;
    const app = await openEnvironment({
      respond: async (request) => {
        if (request.method !== 'PUT') return undefined;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return json(201, { name: 'SMTP_USER', set: true, updatedAt: FIXTURE_NOW });
      },
    });
    click(buttonNamed('Add variable'));
    typeInto(formField<HTMLInputElement>('Name'), 'SMTP_USER');
    typeInto(formField<HTMLTextAreaElement>('Value'), SECRET);
    click(buttonNamed('Save variable'));
    // Cleared as soon as it is sent, before the answer.
    await waitFor(() => app.requests.some((request) => request.method === 'PUT'));
    expect(formField<HTMLTextAreaElement>('Value').value).toBe('');
    release();
    await waitFor(() => hasText('SMTP_USER') && settingsDialog()!.querySelector('form') === null);
    const put = app.requests.find((request) => request.method === 'PUT');
    expect(put).toEqual({ method: 'PUT', path: `${ENV_PATH}/SMTP_USER`, body: { value: SECRET } });
    expect(hasText('3 variables')).toBe(true);
    expectForgotten(app, SECRET);
  });

  it('refuses reserved names with the reason, and warns about short values', async () => {
    const app = await openEnvironment();
    click(buttonNamed('Add variable'));
    typeInto(formField<HTMLInputElement>('Name'), 'ORCH_TOKEN');
    typeInto(formField<HTMLTextAreaElement>('Value'), 'abc');
    expect(
      hasText('Values under 8 characters cannot be hidden from logs and session output.'),
    ).toBe(true);
    click(buttonNamed('Save variable'));
    expect(hasText("Names starting with ORCH_ are reserved for the product's own variables.")).toBe(
      true,
    );
    typeInto(formField<HTMLInputElement>('Name'), 'GZCTF_URL');
    click(buttonNamed('Save variable'));
    expect(hasText('GZCTF_URL already exists: use Replace on its row.')).toBe(true);
    expect(app.requests.filter((request) => request.method === 'PUT')).toEqual([]);
  });

  it('replaces a value from an empty field, with no way to reveal the old one', async () => {
    const app = await openEnvironment();
    click(buttonNamed('Replace GZCTF_TOKEN'));
    const value = formField<HTMLTextAreaElement>('Value');
    expect(value.value).toBe('');
    const names = Array.from(settingsDialog()!.querySelectorAll('button')).map(
      (button) => button.getAttribute('aria-label') ?? button.textContent,
    );
    expect(names.filter((name) => /reveal|show|copy/i.test(name))).toEqual([]);
    typeInto(value, SECRET);
    click(buttonNamed('Save value'));
    await waitFor(() => settingsDialog()!.querySelector('form') === null);
    expect(app.requests.find((request) => request.method === 'PUT')).toEqual({
      method: 'PUT',
      path: `${ENV_PATH}/GZCTF_TOKEN`,
      body: { value: SECRET },
    });
    expectForgotten(app, SECRET);
  });

  it('reports a refused value without quoting it, and does not keep it', async () => {
    const app = await openEnvironment({
      respond: (request) => (request.method === 'PUT' ? json(409, environmentLimit) : undefined),
    });
    click(buttonNamed('Replace GZCTF_TOKEN'));
    typeInto(formField<HTMLTextAreaElement>('Value'), SECRET);
    click(buttonNamed('Save value'));
    await waitFor(() => hasText('Limit reached: A project holds at most 100 variables'));
    expect(hasText('Type the value again to retry.')).toBe(true);
    expect(hasText('To set it with Docker Compose')).toBe(false);
    expectForgotten(app, SECRET);
  });

  it('says where the encryption key goes when the server has none', async () => {
    const app = await openEnvironment({
      respond: (request) =>
        request.method === 'PUT' || request.method === 'POST'
          ? json(409, environmentKeyMissing)
          : undefined,
    });
    click(buttonNamed('Replace GZCTF_TOKEN'));
    typeInto(formField<HTMLTextAreaElement>('Value'), SECRET);
    click(buttonNamed('Save value'));
    await waitFor(() =>
      hasText(
        'This server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store values. Type the value again once the key is set.',
      ),
    );
    const form = settingsDialog()!.querySelector('form')!;
    expect(missingKeySteps(form)).toEqual([]);
    expectForgotten(app, SECRET);
    // Typing again clears the refusal and its steps.
    typeInto(formField<HTMLTextAreaElement>('Value'), 'x');
    expect(hasText('To set it with Docker Compose', form)).toBe(false);
    click(buttonNamed('Cancel'));
    await waitFor(() => settingsDialog()!.querySelector('form') === null);

    click(buttonNamed('Paste .env'));
    typeInto(formField<HTMLTextAreaElement>('Contents of a .env file'), PASTED_ENV);
    click(buttonNamed('Import 3 variables'));
    await waitFor(() => hasText('Paste the file again once the key is set.'));
    expect(
      missingKeySteps(settingsDialog()!.querySelector('form[aria-label="Paste .env"]')!),
    ).toEqual([]);
    expectForgotten(app, 'sk-paste-0123456789');
  });

  it('imports a pasted .env, reporting skipped lines by number and never their value', async () => {
    const app = await openEnvironment();
    click(buttonNamed('Paste .env'));
    typeInto(formField<HTMLTextAreaElement>('Contents of a .env file'), PASTED_ENV);
    const summary = settingsDialog()!.querySelector('form[aria-label="Paste .env"] [aria-live]')!;
    expect(summary.textContent).toContain('3 variables to import: GZCTF_URL, GZCTF_TOKEN, SHORT');
    expect(summary.textContent).toContain('(replaces GZCTF_URL, GZCTF_TOKEN)');
    expect(summary.textContent).toContain('Line 4 skipped: Expected NAME=VALUE');
    expect(summary.textContent).toContain('Line 5 skipped: This name is reserved');
    expect(summary.textContent).toContain('Too short to be hidden from logs: SHORT');
    for (const value of ['localhost:8080', 'sk-paste-0123456789', 'never-allowed', 'abc']) {
      expect(summary.textContent).not.toContain(value);
    }
    click(buttonNamed('Import 3 variables'));
    await waitFor(() => settingsDialog()!.querySelector('form') === null);
    expect(app.requests.find((request) => request.method === 'POST')).toEqual({
      method: 'POST',
      path: `${ENV_PATH}/import`,
      body: {
        variables: [
          { name: 'GZCTF_URL', value: 'http://localhost:8080' },
          { name: 'GZCTF_TOKEN', value: 'sk-paste-0123456789' },
          { name: 'SHORT', value: 'abc' },
        ],
      },
    });
    expect(hasText('3 variables')).toBe(true);
    expectForgotten(app, 'sk-paste-0123456789');
  });

  it('deletes a variable after asking', async () => {
    const app = await openEnvironment();
    click(buttonNamed('Delete GZCTF_URL'));
    await waitFor(() => hasText('Delete GZCTF_URL?'));
    click(buttonNamed('Delete'));
    await waitFor(() => !hasText('Delete GZCTF_URL?'));
    expect(app.requests.find((request) => request.method === 'DELETE')?.path).toBe(
      `${ENV_PATH}/GZCTF_URL`,
    );
    expect(hasText('1 variable')).toBe(true);
    expect(settingsDialog()!.querySelector('[aria-label="Delete GZCTF_URL"]')).toBeNull();
  });

  it('keeps a replacement draft when another variable row is clicked', async () => {
    await openEnvironment();
    click(buttonNamed('Replace GZCTF_TOKEN'));
    typeInto(formField<HTMLTextAreaElement>('Value'), SECRET);
    const otherReplace = buttonNamed('Replace GZCTF_URL');
    click(otherReplace);
    expect(formField<HTMLTextAreaElement>('Value').value).toBe(SECRET);
    expect(otherReplace.disabled).toBe(true);
    click(buttonNamed('Cancel'));
    expect(otherReplace.disabled).toBe(false);
  });

  it('keeps the pasted environment text when a variable row is clicked', async () => {
    await openEnvironment();
    click(buttonNamed('Paste .env'));
    typeInto(formField<HTMLTextAreaElement>('Contents of a .env file'), PASTED_ENV);
    click(buttonNamed('Replace GZCTF_URL'));
    expect(formField<HTMLTextAreaElement>('Contents of a .env file').value).toBe(PASTED_ENV);
  });

  it.each([
    ['Replace GZCTF_TOKEN', 'Value', SECRET],
    ['Paste .env', 'Contents of a .env file', PASTED_ENV],
  ])(
    'keeps the %s draft while a focus refresh fails and is retried',
    async (opener, label, draft) => {
      let failing = false;
      await openEnvironment({
        respond: ({ method, pathname }) =>
          failing && method === 'GET' && pathname === ENV_PATH
            ? error(503, 'Unavailable', 'Temporary environment outage')
            : undefined,
      });
      click(buttonNamed(opener));
      typeInto(formField<HTMLTextAreaElement>(label), draft);
      failing = true;
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await waitFor(() => hasText('Could not refresh the variables: Temporary environment outage'));
      expect(formField<HTMLTextAreaElement>(label).value).toBe(draft);

      failing = false;
      click(buttonNamed('Retry'));
      await waitFor(
        () => !hasText('Could not refresh the variables: Temporary environment outage'),
      );
      expect(formField<HTMLTextAreaElement>(label).value).toBe(draft);
    },
  );

  it('keeps a replacement form open and locks its input while the save is pending', async () => {
    let release = (): void => undefined;
    const app = await openEnvironment({
      respond: async ({ method }) => {
        if (method !== 'PUT') return undefined;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return json(200, { name: 'GZCTF_TOKEN', set: true, updatedAt: FIXTURE_NOW });
      },
    });
    click(buttonNamed('Replace GZCTF_TOKEN'));
    const value = formField<HTMLTextAreaElement>('Value');
    typeInto(value, SECRET);
    click(buttonNamed('Save value'));
    await waitFor(() => app.requests.some(({ method }) => method === 'PUT'));
    press(value, 'Escape');
    const keptOpen = Boolean(
      settingsDialog()?.querySelector('form[aria-label="Replace GZCTF_TOKEN"]'),
    );
    const lockedValue = value.matches(':disabled');
    release();
    await settle();

    expect(keptOpen).toBe(true);
    expect(lockedValue).toBe(true);
    await waitFor(() => settingsDialog()?.querySelector('form') === null);
  });

  it('stops adding at the limit, and degrades on a server without the routes', async () => {
    await openEnvironment({ mock: { projectSettings: { environment: 'full' } } });
    await waitFor(() => hasText('100 variables'));
    expect(buttonNamed('Add variable').disabled).toBe(true);
    expect(hasText('100 of 100 variables: delete one to add another.')).toBe(true);
    cleanup();
    await openEnvironment({ mock: { projectSettings: { environment: 'missing' } } });
    await waitFor(() => hasText('This server does not store environment variables yet.'));
    expect(buttonNamed('Add variable').disabled).toBe(true);
    expect(buttonNamed('Paste .env').disabled).toBe(true);
  });

  it('keeps no value when the form is cancelled', async () => {
    const app = await openEnvironment();
    click(buttonNamed('Add variable'));
    typeInto(formField<HTMLTextAreaElement>('Value'), SECRET);
    click(buttonNamed('Cancel'));
    expectForgotten(app, SECRET);
  });
});
