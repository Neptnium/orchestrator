// @vitest-environment jsdom
import { MAX_SCRIPT_STEPS, ProjectSchema } from '@app/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasText, renderApp, typeInto, waitFor, type RecordedRequest } from '../../../test/app';
import { cleanup, click, focused, press } from '../../../test/dom';
import { LONG_COMMAND, settingsUrl } from '../../../test/fixtures/v2/project-settings/data.ts';
import {
  buttonNamed,
  settingsDialog,
  settingsTitle,
} from '../../../test/fixtures/v2/project-settings/dom.ts';
import {
  settingsServer,
  type SettingsServer,
} from '../../../test/fixtures/v2/project-settings/server.ts';
import { error } from '../../../test/fixtures/v2/responses.ts';
import { projectRecord } from '../../../test/fixtures/v2/shared/project.ts';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
});

/**
 * Opens the Scripts tab.
 *
 * @param server - The project server; a fresh one by default.
 * @returns The recorded requests and the server.
 */
async function openScripts(server: SettingsServer = settingsServer()) {
  const app = await renderApp({ route: settingsUrl('scripts', '/'), respond: server.respond });
  await waitFor(() => settingsTitle() === 'Scripts' && field('Step 1 command') !== null);
  return { requests: app.requests, server };
}

/**
 * A field of the tab by its accessible name.
 *
 * @param label - `aria-label`.
 * @returns The field, or null.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states what it selects, like querySelector<T>.
function field<T extends HTMLInputElement | HTMLTextAreaElement = HTMLTextAreaElement>(
  label: string,
): T | null {
  return settingsDialog()?.querySelector<T>(`[aria-label="${label}"]`) ?? null;
}

/**
 * The commands of the shown phase, in order.
 *
 * @returns The commands.
 */
function commands(): string[] {
  return Array.from(
    settingsDialog()?.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label$=" command"]') ??
      [],
  ).map((textarea) => textarea.value);
}

/**
 * The `settings.scripts` of each PATCH.
 *
 * @param requests - Recorded requests.
 * @returns The scripts sent.
 */
function sentScripts(requests: readonly RecordedRequest[]): unknown[] {
  return requests
    .filter((request) => request.method === 'PATCH')
    .map((request) => (request.body as { settings: { scripts: unknown } }).settings.scripts);
}

/**
 * The footer's status line.
 *
 * @returns Its text.
 */
function footer(): string {
  return settingsDialog()?.querySelector('[role="status"].text-secondary')?.textContent ?? '';
}

describe('Scripts tab', () => {
  it("shows the Setup steps, the phase's text and the path variables", async () => {
    await openScripts();
    expect(commands()).toEqual(['pnpm install --frozen-lockfile', 'python3 tools/gzctf.py check']);
    expect(field<HTMLInputElement>('Step 1 time limit in minutes')?.value).toBe('30');
    expect(hasText('A failed step stops launch.')).toBe(true);
    expect(hasText('$ORCH_WORKTREE')).toBe(true);
    expect(hasText('2 of 20 steps · enabled steps 40 of 240 min')).toBe(true);
    expect(footer()).toBe('No unsaved changes');
    expect(buttonNamed('Save changes').disabled).toBe(true);
  });

  it('moves a step with the arrow keys on its handle, keeping focus on it', async () => {
    const { requests, server } = await openScripts();
    const handle = buttonNamed('Move Step 2');
    handle.focus();
    press(handle, 'ArrowUp');
    expect(commands()).toEqual(['python3 tools/gzctf.py check', 'pnpm install --frozen-lockfile']);
    expect(focused()).toBe(buttonNamed('Move Step 1'));
    expect(hasText('Step moved to position 1 of 2.')).toBe(true);
    // Arrows past either end do nothing.
    press(focused()!, 'ArrowUp');
    expect(commands()[0]).toBe('python3 tools/gzctf.py check');
    press(focused()!, 'End');
    expect(commands()).toEqual(['pnpm install --frozen-lockfile', 'python3 tools/gzctf.py check']);
    press(focused()!, 'Home');
    expect(footer()).toBe('Unsaved changes to Setup');

    click(buttonNamed('Save changes'));
    await waitFor(
      () => server.project().settings.scripts.setup[0]?.command === 'python3 tools/gzctf.py check',
    );
    expect(sentScripts(requests)).toEqual([
      {
        setup: [
          {
            name: null,
            command: 'python3 tools/gzctf.py check',
            timeLimitMinutes: 10,
            enabled: true,
          },
          {
            name: null,
            command: 'pnpm install --frozen-lockfile',
            timeLimitMinutes: 30,
            enabled: true,
          },
        ],
      },
    ]);
    await waitFor(() => footer() === 'No unsaved changes');
  });

  it('moves a step by dragging its handle', async () => {
    await openScripts();
    // jsdom has no layout: each step is 100px tall, one under the other.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const index = Array.from(this.parentElement?.children ?? []).indexOf(this);
      return { top: index * 100, height: 80, bottom: index * 100 + 80 } as DOMRect;
    });
    Object.assign(HTMLElement.prototype, { setPointerCapture: () => undefined });
    const handle = buttonNamed('Move Step 1');
    const pointer = (type: string, clientY: number): void => {
      act(() => {
        handle.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 1,
            clientY,
          }),
        );
      });
    };
    pointer('pointerdown', 40);
    expect(handle.closest('li')?.className).toContain('shadow-popover');
    pointer('pointermove', 150);
    expect(commands()).toEqual(['python3 tools/gzctf.py check', 'pnpm install --frozen-lockfile']);
    pointer('pointerup', 150);
    expect(handle.closest('li')?.className).not.toContain('shadow-popover');
    expect(hasText('Step moved to position 2 of 2.')).toBe(true);
    expect(footer()).toBe('Unsaved changes to Setup');
  });

  it('adds a step with the default limit and deletes one, moving focus sensibly', async () => {
    await openScripts();
    click(buttonNamed('Add step'));
    expect(field<HTMLInputElement>('Step 3 time limit in minutes')?.value).toBe('30');
    expect(focused()).toBe(field('Step 3 command'));
    click(buttonNamed('Delete Step 1'));
    expect(commands()).toEqual(['python3 tools/gzctf.py check', '']);
    expect(focused()).toBe(buttonNamed('Move Step 1'));
    click(buttonNamed('Delete Step 2'));
    click(buttonNamed('Delete Step 1'));
    expect(focused()).toBe(buttonNamed('Add step'));
    expect(hasText('No setup steps yet.')).toBe(true);
  });

  it('shows the limits before the server would refuse them, and blocks Save', async () => {
    const { requests } = await openScripts();
    typeInto(field<HTMLInputElement>('Step 1 time limit in minutes')!, '500');
    expect(hasText('1 to 120 minutes')).toBe(true);
    expect(
      field<HTMLInputElement>('Step 1 time limit in minutes')?.getAttribute('aria-invalid'),
    ).toBe('true');
    expect(buttonNamed('Save changes').disabled).toBe(true);
    expect(hasText('Fix the steps marked in red to save.')).toBe(true);

    typeInto(field<HTMLInputElement>('Step 1 time limit in minutes')!, '120');
    typeInto(field<HTMLInputElement>('Step 2 time limit in minutes')!, '120');
    click(buttonNamed('Add step'));
    expect(hasText('enabled steps 270 of 240 min')).toBe(true);
    expect(hasText('The enabled steps may last 240 minutes in all')).toBe(true);
    click(settingsDialog()!.querySelector<HTMLButtonElement>('[aria-label="Step 3 enabled"]')!);
    expect(hasText('The enabled steps may last 240 minutes in all')).toBe(false);

    typeInto(field('Step 3 command')!, `${LONG_COMMAND} ${'x'.repeat(400)}`);
    expect(hasText('At most 4,000 characters')).toBe(true);
    expect(buttonNamed('Save changes').disabled).toBe(true);
    expect(requests.filter((request) => request.method === 'PATCH')).toEqual([]);
  });

  it('stops adding steps at the limit of a phase', async () => {
    const full = ProjectSchema.parse({
      ...projectRecord(),
      settings: {
        scripts: {
          setup: Array.from({ length: MAX_SCRIPT_STEPS }, (_, index) => ({
            command: `make step-${String(index + 1)}`,
            timeLimitMinutes: 1,
          })),
        },
      },
    });
    await openScripts(settingsServer(full));
    expect(buttonNamed('Add step').disabled).toBe(true);
    expect(hasText('A phase holds at most 20 steps: delete one to add another.')).toBe(true);
  });

  it("keeps both phases' drafts and saves them together", async () => {
    const { requests, server } = await openScripts();
    click(settingsDialog()!.querySelector<HTMLButtonElement>('[aria-label="Step 2 enabled"]')!);
    click(buttonNamed('Cleanup'));
    expect(commands()).toEqual(['docker compose down']);
    expect(hasText('Every step runs, even after one fails.')).toBe(true);
    typeInto(field<HTMLInputElement>('Step 1 name')!, 'Stop services');
    expect(footer()).toBe('Unsaved changes to Setup and Cleanup');
    click(buttonNamed('Setup'));
    expect(field('Step 2 command')?.className).toContain('opacity-60');
    click(buttonNamed('Save changes'));
    await waitFor(() => server.project().settings.scripts.cleanup[0]?.name === 'Stop services');
    expect(sentScripts(requests)).toEqual([
      {
        setup: [
          {
            name: null,
            command: 'pnpm install --frozen-lockfile',
            timeLimitMinutes: 30,
            enabled: true,
          },
          {
            name: null,
            command: 'python3 tools/gzctf.py check',
            timeLimitMinutes: 10,
            enabled: false,
          },
        ],
        cleanup: [
          {
            name: 'Stop services',
            command: 'docker compose down',
            timeLimitMinutes: 2,
            enabled: true,
          },
        ],
      },
    ]);
  });

  it('saves a command edit that changes only whitespace', async () => {
    const { requests, server } = await openScripts();
    const script = server.project().settings.scripts.setup[0]!;
    const command = `  ${script.command}\n`;
    typeInto(field('Step 1 command')!, command);
    expect(buttonNamed('Save changes').disabled).toBe(false);
    click(buttonNamed('Save changes'));
    await waitFor(() => footer() === 'No unsaved changes');
    expect(sentScripts(requests)).toEqual([
      { setup: [{ ...script, command }, server.project().settings.scripts.setup[1]] },
    ]);
    expect(commands()[0]).toBe(command);
  });

  it('keeps script edits made while an earlier version of the phase is saving', async () => {
    const { requests, server } = await openScripts();
    const held = server.hold();
    typeInto(field('Step 1 command')!, 'pnpm install');
    typeInto(field('Step 2 command')!, 'pnpm lint');
    click(buttonNamed('Save changes'));
    await waitFor(() => sentScripts(requests).length === 1);
    typeInto(field('Step 1 command')!, 'pnpm install --offline');
    held.release();

    await waitFor(() => footer() !== 'Saving…');
    expect(server.project().settings.scripts.setup[0]?.command).toBe('pnpm install');
    expect(commands()).toEqual(['pnpm install --offline', 'pnpm lint']);
    expect(footer()).toBe('Unsaved changes to Setup');
    click(buttonNamed('Save changes'));
    await waitFor(() => footer() === 'No unsaved changes');
    expect(server.project().settings.scripts.setup[0]?.command).toBe('pnpm install --offline');
  });

  it('keeps the drafts when the server refuses them', async () => {
    const server = settingsServer();
    await openScripts(server);
    server.refuseNext(error(400, 'Bad Request', 'settings.scripts.setup: invalid'));
    typeInto(field('Step 1 command')!, 'pnpm install');
    click(buttonNamed('Save changes'));
    await waitFor(() => hasText('Could not save: settings.scripts.setup: invalid'));
    expect(commands()[0]).toBe('pnpm install');
    expect(footer()).toBe('Unsaved changes to Setup');
    click(buttonNamed('Discard'));
    expect(commands()[0]).toBe('pnpm install --frozen-lockfile');
  });
});
