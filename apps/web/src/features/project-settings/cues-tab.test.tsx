// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasText,
  renderApp,
  settle,
  typeInto,
  waitFor,
  type RenderAppOptions,
} from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import {
  cueLimit,
  cueScriptRunning,
  sampleCues,
  settingsUrl,
} from '../../../test/fixtures/v2/project-settings/data.ts';
import {
  buttonNamed,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom.ts';
import { json } from '../../../test/fixtures/v2/responses.ts';
import { fixtureId } from '../../../test/fixtures/v2/shared/ids.ts';
import { project } from '../../../test/fixtures/v2/shared/project.ts';
import { workerBySlug } from '../../../test/fixtures/v2/shared/sessions.ts';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

/**
 * Opens the Cues tab and waits for its list.
 *
 * @param options - Other `renderApp` options.
 * @returns The recorded requests.
 */
async function openCues(options: Partial<RenderAppOptions> = {}) {
  const app = await renderApp({ route: settingsUrl('cues', '/'), ...options });
  await waitFor(() => settingsTitle() === 'Cues');
  await waitFor(() => /\d cues?|does not support/.test(settingsDialog()?.textContent ?? ''));
  return app.requests;
}

/**
 * A field of the open cue form by its label.
 *
 * @param label - The label's text.
 * @returns The field.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states what it selects, like querySelector<T>.
function formField<T extends HTMLInputElement | HTMLTextAreaElement>(label: string): T {
  const element = Array.from(settingsDialog()!.querySelectorAll('form label')).find(
    (candidate) => candidate.textContent.trim() === label,
  );
  const found = document.getElementById(element?.getAttribute('for') ?? '');
  if (found === null) throw new Error(`No field "${label}"`);
  return found as T;
}

/** The first cue of the mockup ("Run checks", a command). */
const runChecks = sampleCues[0]!;

describe('Cues tab', () => {
  it('lists the cues with their kind and body', async () => {
    await openCues();
    expect(hasText('2 cues')).toBe(true);
    const rows = Array.from(settingsDialog()!.querySelectorAll('ul[aria-label="Cues"] > li'));
    expect(rows.map((row) => row.querySelector('.font-medium')?.textContent)).toEqual([
      'Run checks',
      'Review my changes',
    ]);
    expect(rows[0]?.textContent).toContain('Command');
    expect(rows[0]?.textContent).toContain('python3 tools/gzctf.py check');
    expect(rows[1]?.textContent).toContain('Prompt');
    expect(buttonNamed('Run the Run checks cue')).toBeDefined();
    expect(buttonNamed('Send the Review my changes cue')).toBeDefined();
  });

  it('creates a command cue, checked with the protocol first', async () => {
    const requests = await openCues();
    click(buttonNamed('New cue'));
    click(buttonNamed('Create cue'));
    expect(hasText('Enter a name')).toBe(true);
    expect(hasText('Body must not be blank')).toBe(true);
    typeInto(formField<HTMLInputElement>('Name'), 'Lint');
    click(buttonNamed('Command'));
    typeInto(formField<HTMLTextAreaElement>('Command'), ` ${'x'.repeat(4000)}`);
    click(buttonNamed('Create cue'));
    expect(hasText('A command cue holds at most 4,000 characters')).toBe(true);
    expect(hasText('4,001 / 4,000 characters')).toBe(true);
    const body = '  pnpm lint\n  pnpm test\n';
    typeInto(formField<HTMLTextAreaElement>('Command'), body);
    click(buttonNamed('Create cue'));
    await waitFor(() => hasText('3 cues'));
    expect(requests.find((request) => request.method === 'POST')).toEqual({
      method: 'POST',
      path: `/api/projects/${project.id}/cues`,
      body: { name: 'Lint', kind: 'command', body, description: null },
    });
  });

  it('edits a cue, sending only what changed', async () => {
    const requests = await openCues();
    click(buttonNamed('Edit the Run checks cue'));
    expect(formField<HTMLInputElement>('Name').value).toBe('Run checks');
    typeInto(formField<HTMLInputElement>('Name'), 'Run all checks');
    typeInto(formField<HTMLInputElement>('Description (optional)'), 'Before every PR');
    click(buttonNamed('Save cue'));
    await waitFor(
      () => hasText('Run all checks') && settingsDialog()!.querySelector('form') === null,
    );
    expect(requests.find((request) => request.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: `/api/cues/${runChecks.id}`,
      body: { name: 'Run all checks', description: 'Before every PR' },
    });
  });

  it('saves a cue edit that changes only whitespace', async () => {
    const requests = await openCues();
    click(buttonNamed('Edit the Run checks cue'));
    const body = `  ${runChecks.body}\n`;
    typeInto(formField<HTMLTextAreaElement>('Command'), body);
    click(buttonNamed('Save cue'));
    await waitFor(() => settingsDialog()!.querySelector('form') === null);
    expect(requests.find((request) => request.method === 'PATCH')?.body).toEqual({ body });
  });

  it('keeps the active cue draft when another row is clicked', async () => {
    await openCues();
    click(buttonNamed('Edit the Run checks cue'));
    typeInto(formField<HTMLTextAreaElement>('Command'), 'pnpm lint');
    const otherEdit = buttonNamed('Edit the Review my changes cue');
    click(otherEdit);
    expect(formField<HTMLTextAreaElement>('Command').value).toBe('pnpm lint');
    expect(otherEdit.disabled).toBe(true);
    click(buttonNamed('Cancel'));
    expect(otherEdit.disabled).toBe(false);
  });

  it('deletes a cue after asking', async () => {
    const requests = await openCues();
    click(buttonNamed('Delete the Run checks cue'));
    await waitFor(() => hasText('Delete Run checks?'));
    click(buttonNamed('Delete'));
    await waitFor(() => hasText('1 cue') && !hasText('Delete Run checks?'));
    expect(requests.find((request) => request.method === 'DELETE')?.path).toBe(
      `/api/cues/${runChecks.id}`,
    );
  });

  it("runs a cue in one of the project's sessions, and explains a refusal", async () => {
    let refuse = false;
    const requests = await openCues({
      projectStreams: {},
      respond: (request) =>
        refuse && request.pathname.endsWith('/run') ? json(409, cueScriptRunning) : undefined,
    });
    click(buttonNamed('Run the Run checks cue'));
    const item = await waitFor(() =>
      document.querySelector<HTMLElement>(
        '[role="menu"][aria-label="Run Run checks in"] [role="menuitem"]:not([aria-disabled])',
      ),
    );
    const title = item.querySelector('.text-ui')?.textContent ?? '';
    click(item);
    await waitFor(() => hasText(`Running in ${title}.`));
    const run = requests.find((request) => request.path.endsWith('/run'));
    expect(run?.path).toMatch(new RegExp(`^/api/sessions/[0-9a-f-]{36}/cues/${runChecks.id}/run$`));

    refuse = true;
    click(buttonNamed('Run the Run checks cue'));
    click(
      await waitFor(() =>
        document.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]:not([aria-disabled])'),
      ),
    );
    await waitFor(() => hasText('Another command cue is running in that session.'));
  });

  it('offers a newly streamed session while the cue picker is open on the board', async () => {
    const app = await renderApp({ route: settingsUrl('cues', `/projects/${project.id}/board`) });
    const trigger = await waitFor(() => buttonNamed('Run the Run checks cue'));
    const stream = await waitFor(() =>
      app.projectStreams.find(
        (candidate) =>
          candidate.url === `/api/projects/${project.id}/stream` && !candidate.closed(),
      ),
    );
    click(trigger);
    await waitFor(() => document.querySelector('[role="menuitem"]:not([aria-disabled])'));
    const title = 'Nightly triage';
    const session = {
      ...workerBySlug('elf-run').summary,
      id: fixtureId(2, 650),
      name: 'nightly-triage',
      title,
    };
    act(() => {
      stream.send('session', { session, archivedSessionCount: 1 });
    });
    await settle();
    expect(document.querySelector(`[data-session-id="${session.id}"]`)).not.toBeNull();
    const choices = Array.from(document.querySelectorAll('[role="menuitem"]'));
    const newSession = choices.find(
      (item) => item.querySelector('.text-ui')?.textContent === title,
    );
    expect(newSession).toBeDefined();
  });

  it('stops at the limit, and degrades on a server without the routes', async () => {
    await openCues({ mock: { projectSettings: { cues: 'full' } } });
    expect(hasText('50 cues')).toBe(true);
    expect(buttonNamed('New cue').disabled).toBe(true);
    expect(hasText('50 of 50 cues: delete one to add another.')).toBe(true);
    cleanup();
    await openCues({ mock: { projectSettings: { cues: 'missing' } } });
    expect(hasText('This server does not support cues yet.')).toBe(true);
    expect(buttonNamed('New cue').disabled).toBe(true);
  });

  it('explains a refused creation', async () => {
    await openCues({
      respond: (request) => (request.method === 'POST' ? json(409, cueLimit) : undefined),
    });
    click(buttonNamed('New cue'));
    typeInto(formField<HTMLInputElement>('Name'), 'One more');
    typeInto(formField<HTMLTextAreaElement>('Prompt'), 'Check again.');
    click(buttonNamed('Create cue'));
    await waitFor(() => hasText('A project holds at most 50 cues.'));
  });
});
