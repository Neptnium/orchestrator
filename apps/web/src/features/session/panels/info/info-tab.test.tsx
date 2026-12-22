// @vitest-environment jsdom
import { act } from 'react';
import { parseSessionEvent, type SessionDetail } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, settle, waitFor } from '../../../../../test/app';
import { cleanup, click } from '../../../../../test/dom';
import {
  FIXTURE_NOW,
  fixtureTime,
  sessionStreams,
  workerBySlug,
  type MockResponse,
} from '../../../../../test/fixtures/v2';
import { error, json } from '../../../../../test/fixtures/v2/responses.ts';
import { organizationAccount } from '../../../../../test/fixtures/v2/organizations/data';
import {
  INFO_EMPTY_SESSION_ID,
  INFO_SESSION_ID,
  infoSession,
  infoSessionHistory,
  pullRequestVariants,
  speedTrapPullRequest,
} from '../../../../../test/fixtures/v2/session/panels/info/data.ts';

/** Page of the Info panel's speed-trap session (V2WorkerInfo.html). */
const INFO_ROUTE = `/sessions/${INFO_SESSION_ID}`;

/** Another member of the organization, the viewer in the visibility tests. */
const TEAMMATE = '00000001-0000-4000-8000-0000000000aa';

beforeEach(() => {
  // The fixtures' "now", moving on with real time (the meters and ages depend on it).
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  vi.setSystemTime(Date.parse(FIXTURE_NOW));
  localStorage.setItem('shell.sidePanelTab', '"info"');
  localStorage.setItem('shell.sidePanelOpen', 'true');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * Route of a shared fixture session.
 *
 * @param slug - Fixture slug.
 * @returns The path.
 */
function routeOf(slug: string): string {
  return `/sessions/${workerBySlug(slug).summary.id}`;
}

/**
 * The side panel, once the Info tab has drawn its session.
 *
 * @returns The `aside`.
 */
async function infoPanel(): Promise<HTMLElement> {
  return waitFor(() => {
    const aside = document.querySelector<HTMLElement>('aside[aria-label="Info"]');
    return aside !== null && hasText('Session controls', aside) ? aside : null;
  });
}

/**
 * A section of the panel, by its accessible name.
 *
 * @param panel - The panel.
 * @param name - Section name ("Pull request").
 * @returns The section.
 */
function section(panel: HTMLElement, name: string): HTMLElement {
  const found = panel.querySelector<HTMLElement>(`section[aria-label="${name}"]`);
  if (found === null) throw new Error(`No "${name}" section`);
  return found;
}

/**
 * A toggle of the session controls.
 *
 * @param label - Its label.
 * @returns The switch.
 */
function toggle(label: string): HTMLButtonElement {
  const found = named<HTMLButtonElement>('button[role="switch"]', label);
  if (found === null) throw new Error(`No "${label}" switch`);
  return found;
}

/**
 * The Info session with some toggles changed, as the server would answer.
 *
 * @param automation - Toggles to change.
 * @returns The session.
 */
function withAutomation(automation: Partial<SessionDetail['automation']>): SessionDetail {
  return { ...infoSession, automation: { ...infoSession.automation, ...automation } };
}

describe('Info tab', () => {
  it('draws V2WorkerInfo.html: pull request, commits, controls, activity and usage', async () => {
    const { requests } = await renderApp({ route: INFO_ROUTE });
    const panel = await infoPanel();
    const pr = section(panel, 'Pull request');
    await waitFor(() => hasText(speedTrapPullRequest.title, pr));
    expect(hasText('ao/speed-trap/root → main', pr)).toBe(true);
    expect(named<HTMLAnchorElement>('a', 'PR #95')?.href).toBe(speedTrapPullRequest.url);
    expect(hasText('Open', pr)).toBe(true);
    // The state's icon and colour, as on the chips and the view.
    const glyph = pr.querySelector('svg[data-icon="pull-request"]');
    expect(glyph?.getAttribute('class')).toContain('text-green');
    expect(hasText('cctf-maintainer', pr)).toBe(true);
    expect(hasText('50 files · +862', pr)).toBe(true);
    expect(hasText('Checks running', pr)).toBe(true);
    expect(hasText('6 of 9 checks passed · build, e2e and lint running', pr)).toBe(true);
    expect(hasText('Awaiting review', pr)).toBe(true);
    expect(hasText('Required review not submitted.', pr)).toBe(true);
    expect(hasText('Checking merge readiness', pr)).toBe(true);
    // The Review tab is registered: the review row links to it.
    expect(named('button', 'View review details ↗')).not.toBeNull();

    const commits = Array.from(panel.querySelectorAll('button')).find((button) =>
      button.textContent.startsWith('3 commits'),
    );
    expect(commits?.textContent).toContain('+862 −0');

    expect(toggle('Automatically fix CI failures').getAttribute('aria-checked')).toBe('true');
    expect(toggle('Automatically fix review comments').getAttribute('aria-checked')).toBe('true');
    expect(toggle('Archive on merge').getAttribute('aria-checked')).toBe('false');
    expect(named('button', 'About Archive on merge')).not.toBeNull();

    // Current state first, then newest first.
    const rows = Array.from(panel.querySelectorAll('ol[aria-label="Activity"] li'));
    expect(rows.map((row) => row.querySelector('.clip')?.textContent)).toEqual([
      'Idle',
      'Committed fix(osint_multi_speed-trap_qr): limit the speed flag to 3 attempts',
      'Committed docs(osint_multi_speed-trap_qr): link the background watcher in the write-up',
      'Opened PR #95',
      'Committed feat(osint_multi_speed-trap_qr): add Speed Trap motion-blur challenge',
      'Created branch ao/speed-trap/root',
      'Created workspace',
    ]);
    expect(rows.map((row) => row.querySelector('time')?.textContent)).toEqual([
      '4m ago',
      '9m ago',
      '57m ago',
      '1h ago',
      '1h ago',
      '1h ago',
      '1h ago',
    ]);
    expect(named<HTMLAnchorElement>('ol[aria-label="Activity"] a', 'PR #95')?.href).toBe(
      speedTrapPullRequest.url,
    );

    const account = section(panel, 'Account');
    await waitFor(() => hasText('you@example.com', account));
    expect(
      Array.from(account.querySelectorAll('[role="img"]')).map((meter) =>
        meter.getAttribute('aria-label'),
      ),
    ).toEqual(['Weekly: 10% used, now day 6 of 7', 'Weekly, Fable: 5% used, now day 6 of 7']);
    expect(hasText('Now: day 6 of 7', account)).toBe(true);
    // Read once each; the stream keeps them current, nothing polls.
    await settle();
    expect(requests.filter((request) => request.path === '/api/usage')).toHaveLength(1);
    expect(requests.filter((request) => request.path.endsWith('/pull-request'))).toHaveLength(1);
  });

  it('saves a toggle at once and keeps the value the server answers', async () => {
    let release: (response: MockResponse) => void = () => undefined;
    const { requests } = await renderApp({
      route: INFO_ROUTE,
      respond: (request) =>
        request.method === 'PATCH'
          ? new Promise<MockResponse>((resolve) => {
              release = resolve;
            })
          : undefined,
    });
    await infoPanel();
    const archive = toggle('Archive on merge');
    click(archive);
    // Optimistic: on while the request runs, still focusable.
    await waitFor(() => archive.getAttribute('aria-checked') === 'true');
    expect(archive.getAttribute('aria-busy')).toBe('true');
    expect(archive.disabled).toBe(false);
    expect(requests.find((request) => request.method === 'PATCH')?.body).toEqual({
      automation: { archiveOnMerge: true },
    });
    release(json(200, withAutomation({ archiveOnMerge: true })));
    await waitFor(() => archive.getAttribute('aria-busy') === null);
    expect(archive.getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector('aside [role="alert"]')).toBeNull();
  });

  it('keeps an archive that arrived while a toggle was saving', async () => {
    let release: (response: MockResponse) => void = () => undefined;
    const archivedAt = fixtureTime(119);
    let session = infoSession;
    const { streams } = await renderApp({
      route: INFO_ROUTE,
      respond: (request) =>
        request.method === 'PATCH'
          ? new Promise<MockResponse>((resolve) => {
              release = resolve;
            })
          : request.method === 'GET' && request.pathname === `/api/sessions/${INFO_SESSION_ID}`
            ? json(200, session)
            : undefined,
    });
    const panel = await infoPanel();
    click(toggle('Archive on merge'));
    await waitFor(() => toggle('Archive on merge').getAttribute('aria-busy') === 'true');
    // The session is archived (elsewhere) while the PATCH answer is on its way.
    session = {
      ...withAutomation({ archiveOnMerge: true }),
      archivedAt,
      updatedAt: archivedAt,
    };
    streams[0]?.send('status', session);
    await waitFor(() => hasText('Unavailable while the session is archived.', panel));
    // The answer was written before the archive: it must not undo it.
    release(json(200, withAutomation({ archiveOnMerge: true })));
    await waitFor(() => toggle('Archive on merge').getAttribute('aria-busy') === null);
    await settle();
    expect(hasText('Unavailable while the session is archived.', panel)).toBe(true);
    expect(toggle('Archive on merge').disabled).toBe(true);
    expect(toggle('Archive on merge').getAttribute('aria-checked')).toBe('true');
  });

  it('keeps both toggles when two saves answer out of order', async () => {
    const held = new Map<string, (response: MockResponse) => void>();
    await renderApp({
      route: INFO_ROUTE,
      respond: (request) => {
        if (request.method !== 'PATCH') return undefined;
        const [key] = Object.keys((request.body as { automation: object }).automation);
        return new Promise<MockResponse>((resolve) => {
          held.set(key ?? '', resolve);
        });
      },
    });
    await infoPanel();
    click(toggle('Automatically fix CI failures'));
    click(toggle('Archive on merge'));
    await waitFor(() => held.size === 2);
    // The server applied the CI change first (t1), then archive on merge (t2); the answers cross.
    held.get('archiveOnMerge')?.(
      json(200, {
        ...withAutomation({ fixCiFailures: false, archiveOnMerge: true }),
        updatedAt: fixtureTime(119, 20),
      }),
    );
    await waitFor(() => toggle('Archive on merge').getAttribute('aria-busy') === null);
    held.get('fixCiFailures')?.(
      json(200, { ...withAutomation({ fixCiFailures: false }), updatedAt: fixtureTime(119, 10) }),
    );
    await waitFor(() => toggle('Automatically fix CI failures').getAttribute('aria-busy') === null);
    await settle();
    expect(toggle('Automatically fix CI failures').getAttribute('aria-checked')).toBe('false');
    expect(toggle('Archive on merge').getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector('aside [role="alert"]')).toBeNull();
  });

  it('keeps the newer value of a toggle when an older save of it answers last', async () => {
    const held: ((response: MockResponse) => void)[] = [];
    let session = infoSession;
    const { streams } = await renderApp({
      route: INFO_ROUTE,
      respond: (request) =>
        request.method === 'PATCH'
          ? new Promise<MockResponse>((resolve) => {
              held.push(resolve);
            })
          : request.method === 'GET' && request.pathname === `/api/sessions/${INFO_SESSION_ID}`
            ? json(200, session)
            : undefined,
    });
    await infoPanel();
    click(toggle('Archive on merge'));
    await waitFor(() => held.length === 1);
    // The server wrote it (t1); its status frame says so before the answer arrives.
    const on = { ...withAutomation({ archiveOnMerge: true }), updatedAt: fixtureTime(119, 10) };
    session = on;
    streams[0]?.send('status', on);
    // Closed and opened again: the new switch knows nothing of the first save.
    click(named<HTMLButtonElement>('header button', 'Info')!);
    await waitFor(() => document.querySelector('aside') === null);
    click(named<HTMLButtonElement>('header button', 'Info')!);
    await infoPanel();
    await waitFor(() => toggle('Archive on merge').getAttribute('aria-checked') === 'true');
    click(toggle('Archive on merge'));
    await waitFor(() => held.length === 2);
    const off = { ...withAutomation({ archiveOnMerge: false }), updatedAt: fixtureTime(119, 20) };
    session = off;
    held[1]?.(json(200, off));
    streams[0]?.send('status', off);
    await waitFor(() => toggle('Archive on merge').getAttribute('aria-busy') === null);
    expect(toggle('Archive on merge').getAttribute('aria-checked')).toBe('false');
    // The first save's answer comes last: older than what the panel shows.
    held[0]?.(json(200, on));
    await settle();
    expect(toggle('Archive on merge').getAttribute('aria-checked')).toBe('false');
  });

  it('lets the read say there is no git host when a null frame comes first', async () => {
    let release: (response: MockResponse) => void = () => undefined;
    const { streams } = await renderApp({
      route: `/sessions/${INFO_EMPTY_SESSION_ID}`,
      respond: (request) =>
        request.pathname.endsWith('/pull-request')
          ? new Promise<MockResponse>((resolve) => {
              release = resolve;
            })
          : undefined,
    });
    const panel = await infoPanel();
    // The stream's snapshot (no pull request) comes before the read's answer.
    streams[0]?.send('pull-request', null);
    await settle();
    release(
      json(501, {
        statusCode: 501,
        error: 'Not Implemented',
        message: 'No git host is configured for this repository.',
        code: 'not_configured',
      }),
    );
    await waitFor(() =>
      hasText('Unavailable: no git host is configured for this repository.', panel),
    );
    expect(toggle('Archive on merge').disabled).toBe(true);
    expect(hasText('No pull request yet.', panel)).toBe(false);
  });

  it('rolls a toggle back and says why when saving fails', async () => {
    await renderApp({
      route: INFO_ROUTE,
      respond: (request) =>
        request.method === 'PATCH'
          ? error(500, 'Internal Server Error', 'Database down')
          : undefined,
    });
    await infoPanel();
    const fixCi = toggle('Automatically fix CI failures');
    click(fixCi);
    const alert = await waitFor(() => document.querySelector('aside [role="alert"]'));
    expect(alert.textContent).toBe('Not saved: Database down');
    expect(fixCi.getAttribute('aria-checked')).toBe('true');
    expect(fixCi.getAttribute('aria-describedby')).toContain(alert.id);
  });

  it('says so when the server kept the previous value (automation not applied)', async () => {
    // The fixtures' PATCH, like a server of this version, ignores `automation`.
    await renderApp({ route: INFO_ROUTE });
    await infoPanel();
    const archive = toggle('Archive on merge');
    click(archive);
    const alert = await waitFor(() => document.querySelector('aside [role="alert"]'));
    expect(alert.textContent).toBe('Not saved: the server kept the previous setting.');
    expect(archive.getAttribute('aria-checked')).toBe('false');
  });

  it('disables the toggles of an archived session, with the reason', async () => {
    const { requests } = await renderApp({ route: routeOf('gift-wrap') });
    const panel = await infoPanel();
    expect(hasText('Unavailable while the session is archived.', panel)).toBe(true);
    for (const label of ['Automatically fix CI failures', 'Archive on merge']) {
      expect(toggle(label).disabled).toBe(true);
    }
    click(toggle('Archive on merge'));
    await settle();
    expect(requests.some((request) => request.method === 'PATCH')).toBe(false);
  });

  it('explains a server without git host and disables the toggles', async () => {
    await renderApp({ route: INFO_ROUTE, mock: { infoPullRequest: 'not-configured' } });
    const panel = await infoPanel();
    await waitFor(() =>
      hasText(
        'No git host is configured for this repository, so its pull requests are not followed.',
        panel,
      ),
    );
    expect(hasText('Unavailable: no git host is configured for this repository.', panel)).toBe(
      true,
    );
    expect(toggle('Automatically fix CI failures').disabled).toBe(true);
    // The commits its pushes listed are still there.
    expect(hasText('3 commits', panel)).toBe(true);
  });

  it.each([
    ['member', false],
    ['admin', true],
  ] as const)(
    'shows the plan meters of a teammate session to an organization %s: %s',
    async (role, visible) => {
      // Signed in as a teammate: the session stays its owner's.
      await renderApp({
        route: INFO_ROUTE,
        mock: { organizationAccount: { ...organizationAccount(role), id: TEAMMATE } },
      });
      const account = section(await infoPanel(), 'Account');
      if (visible) {
        await waitFor(() => account.querySelector('[role="img"]'));
        expect(hasText('you@example.com', account)).toBe(true);
      } else {
        await waitFor(() =>
          hasText('Plan limits are shown to the session owner and admins.', account),
        );
        expect(account.querySelectorAll('[role="img"]')).toHaveLength(0);
        expect(hasText('you@example.com', account)).toBe(false);
      }
    },
  );

  it('degrades quietly when the routes answer 404, and follows live usage events', async () => {
    const elf = workerBySlug('elf-run');
    const { streams } = await renderApp({
      route: routeOf('elf-run'),
      mock: { infoPullRequest: 'none', infoUsage: 'missing' },
    });
    const panel = await infoPanel();
    await waitFor(() => hasText('No pull request yet.', panel));
    const account = section(panel, 'Account');
    await waitFor(() => hasText('The agent has not reported its usage yet.', account));
    expect(hasText('unknown', account)).toBe(true);
    expect(panel.querySelector('[role="alert"]')).toBeNull();

    streams[0]?.emit(
      parseSessionEvent({
        seq: elf.summary.lastSeq + 1,
        ts: fixtureTime(119),
        type: 'usage.updated',
        payload: {
          driver: elf.summary.driver,
          accountLabel: 'you@example.com',
          planLabel: null,
          meters: [
            {
              meterId: 'seven_day',
              label: null,
              model: null,
              windowSeconds: 7 * 24 * 3600,
              usedPercent: 33,
              resetsAt: fixtureTime(120 + 42 * 60),
              status: 'ok',
            },
          ],
        },
      }),
    );
    await waitFor(() => account.querySelector('[role="img"]'));
    expect(account.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
      'Weekly: 33% used, now day 6 of 7',
    );
    expect(hasText('you@example.com', account)).toBe(true);
  });

  it('shows what the session summary knows when the server has no pull request route', async () => {
    await renderApp({
      route: routeOf('speed-trap'),
      respond: (request) =>
        request.pathname.endsWith('/pull-request')
          ? error(404, 'Not Found', 'Cannot GET /api/sessions/x/pull-request')
          : undefined,
    });
    const pr = section(await infoPanel(), 'Pull request');
    await waitFor(() => hasText('PR #95', pr));
    expect(pr.querySelector('h3')).toBeNull();
    expect(hasText('Checks running', pr)).toBe(true);
    expect(hasText('Checking merge readiness', pr)).toBe(true);
  });

  it('follows the pull-request frames of the session stream', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { streams } = await renderApp({ route: routeOf('elf-run') });
    const pr = section(await infoPanel(), 'Pull request');
    await waitFor(() => hasText('No pull request yet.', pr));

    streams[0]?.send('pull-request', pullRequestVariants.approved);
    await waitFor(() => hasText('Ready to merge', pr));
    expect(hasText('Approved by Opus 5.5 (1M context), 1h ago.', pr)).toBe(true);

    streams[0]?.send('pull-request', { number: 'not a pull request' });
    await settle();
    expect(hasText('Ready to merge', pr)).toBe(true);
    expect(warn).toHaveBeenCalled();

    streams[0]?.send('pull-request', null);
    await waitFor(() => hasText('No pull request yet.', pr));
  });

  it('reads the pull request again when it opens after a frame it missed', async () => {
    // What the server has now: PR #95 and the session as the fixtures say, then changed.
    let current = speedTrapPullRequest;
    let session = infoSession;
    const { streams, requests } = await renderApp({
      route: INFO_ROUTE,
      respond: (request) =>
        request.pathname.endsWith('/pull-request')
          ? json(200, current)
          : request.method === 'GET' && request.pathname === `/api/sessions/${INFO_SESSION_ID}`
            ? json(200, session)
            : undefined,
    });
    const pr = section(await infoPanel(), 'Pull request');
    await waitFor(() => hasText('Checking merge readiness', pr));

    // The panel closes; frames and events come while nothing in it listens.
    click(named<HTMLButtonElement>('header button', 'Info')!);
    await waitFor(() => document.querySelector('aside') === null);
    current = pullRequestVariants.approved;
    streams[0]?.send('pull-request', current);
    session = withAutomation({ archiveOnMerge: true });
    streams[0]?.send('status', session);
    streams[0]?.emit(
      parseSessionEvent({
        seq: infoSession.lastSeq + 1,
        ts: fixtureTime(119),
        type: 'branch.pushed',
        payload: {
          branch: 'ao/speed-trap/root',
          headCommit: 'a'.repeat(40),
          previousCommit: speedTrapPullRequest.head.sha,
          forced: false,
          commitCount: 1,
          commits: [
            {
              sha: 'a'.repeat(40),
              subject: 'docs(osint_multi_speed-trap_qr): say why only block 2 gets a limit',
              authoredAt: fixtureTime(119),
              replaces: null,
            },
          ],
        },
      }),
    );
    await settle();

    click(named<HTMLButtonElement>('header button', 'Info')!);
    const panel = await infoPanel();
    // The pull request is read again (frames are not replayed)...
    await waitFor(() => hasText('Ready to merge', section(panel, 'Pull request')));
    expect(requests.filter((request) => request.path.endsWith('/pull-request'))).toHaveLength(2);
    // ...while the page kept the session's toggles and events for it.
    expect(toggle('Archive on merge').getAttribute('aria-checked')).toBe('true');
    expect(
      panel.querySelector('ol[aria-label="Activity"] li:nth-child(2) .clip')?.textContent,
    ).toBe('Committed docs(osint_multi_speed-trap_qr): say why only block 2 gets a limit');
  });

  it('keeps the last pull request and says when reading it again failed', async () => {
    let failing = false;
    await renderApp({
      route: INFO_ROUTE,
      respond: (request) =>
        request.pathname.endsWith('/pull-request')
          ? failing
            ? error(502, 'Bad Gateway', 'The git host did not answer.')
            : json(200, speedTrapPullRequest)
          : undefined,
    });
    const first = await infoPanel();
    await waitFor(() => hasText(speedTrapPullRequest.title, first));
    // Closed and opened again while the git host fails: the read on opening fails.
    click(named<HTMLButtonElement>('header button', 'Info')!);
    await waitFor(() => document.querySelector('aside') === null);
    failing = true;
    click(named<HTMLButtonElement>('header button', 'Info')!);
    const pr = section(await infoPanel(), 'Pull request');
    const alert = await waitFor(() => pr.querySelector('[role="alert"]'), 5000);
    expect(alert.textContent).toBe('Showing the last known state: The git host did not answer.');
    expect(hasText(speedTrapPullRequest.title, pr)).toBe(true);
    failing = false;
    click(named<HTMLButtonElement>('button', 'Try again')!);
    await waitFor(() => pr.querySelector('[role="alert"]') === null);
    expect(hasText('Checking merge readiness', pr)).toBe(true);
  });

  it('keeps following the pull request after the session ends', async () => {
    let session = infoSession;
    // What the session streams answer on connect; changed below as the server would.
    const fixtures = sessionStreams();
    const { streams } = await renderApp({
      route: INFO_ROUTE,
      streams: fixtures,
      respond: (request) =>
        request.method === 'GET' && request.pathname === `/api/sessions/${INFO_SESSION_ID}`
          ? json(200, session)
          : undefined,
    });
    const pr = section(await infoPanel(), 'Pull request');
    await waitFor(() => hasText('Checking merge readiness', pr));
    expect(streams).toHaveLength(1);

    // The worker stops: the page's stream closes after the terminal event.
    const lastSeq = infoSession.lastSeq + 1;
    session = { ...infoSession, status: 'stopped', activity: 'stopped', lastSeq };
    fixtures[INFO_SESSION_ID] = { status: session, events: [...infoSessionHistory] };
    streams[0]?.emit(
      parseSessionEvent({
        seq: lastSeq,
        ts: fixtureTime(119),
        type: 'session.stopped',
        payload: { reason: 'user' },
      }),
    );
    await waitFor(() => streams[0]?.closed());
    // The panel follows the pull request's snapshots by itself, without replaying the log.
    const snapshots = await waitFor(() => streams[1]);
    expect(snapshots.url).toBe(`/api/sessions/${INFO_SESSION_ID}/stream?after=${String(lastSeq)}`);

    // Merged on the git host after the worker stopped...
    snapshots.send('pull-request', pullRequestVariants.merged);
    await waitFor(() => hasText('This pull request was merged.', pr));
    // ...then archived by "Archive on merge": the session's own status frame follows.
    session = { ...session, archivedAt: fixtureTime(119, 30) };
    snapshots.send('status', session);
    await waitFor(() => hasText('Unavailable while the session is archived.'));
    expect(toggle('Archive on merge').disabled).toBe(true);
    // Closing the panel closes its stream.
    expect(snapshots.closed()).toBe(false);
    click(named<HTMLButtonElement>('header button', 'Info')!);
    await waitFor(() => snapshots.closed());
  });

  it('shows the reset of a meter without a tick in the phone sheet', async () => {
    await renderApp({
      route: INFO_ROUTE,
      mobile: true,
      respond: (request) =>
        request.pathname === '/api/usage'
          ? json(200, [
              {
                driver: 'claude-code',
                accountLabel: 'you@example.com',
                planLabel: null,
                meters: [
                  {
                    meterId: 'weekly',
                    label: 'Weekly limit',
                    model: null,
                    windowSeconds: null,
                    usedPercent: 35,
                    resetsAt: fixtureTime(120 + 42 * 60),
                    status: 'ok',
                  },
                ],
                sessionId: INFO_SESSION_ID,
                reportedAt: fixtureTime(117),
              },
            ])
          : undefined,
    });
    click(named<HTMLButtonElement>('button', 'Show the session panel')!);
    const usage = await waitFor(() =>
      document.querySelector<HTMLElement>('[role="dialog"] section[aria-label="Usage"]'),
    );
    await waitFor(() => usage.querySelector('[role="img"]'));
    expect(hasText('Resets', usage)).toBe(true);
  });

  it('bounds the pinned account so the panel above it stays reachable', async () => {
    await renderApp({ route: INFO_ROUTE, mock: { infoUsage: 'many' } });
    const account = section(await infoPanel(), 'Account');
    await waitFor(() => account.querySelectorAll('[role="img"]').length === 20);
    expect(account.className).toContain('max-h-');
    const list = account.querySelector<HTMLElement>('[aria-label="Usage meters"]');
    expect(list?.className).toContain('overflow-y-auto');
    expect(list?.querySelectorAll('[role="img"]')).toHaveLength(20);
  });

  it('shows an error when the pull request cannot be read, and tries again', async () => {
    let failing = true;
    await renderApp({
      route: routeOf('elf-run'),
      respond: (request) =>
        request.pathname.endsWith('/pull-request')
          ? failing
            ? error(502, 'Bad Gateway', 'The git host did not answer.')
            : json(200, pullRequestVariants.merged)
          : undefined,
    });
    const pr = section(await infoPanel(), 'Pull request');
    const alert = await waitFor(() => pr.querySelector('[role="alert"]'), 5000);
    expect(alert.textContent).toBe('Could not load the pull request: The git host did not answer.');
    failing = false;
    click(named<HTMLButtonElement>('button', 'Try again')!);
    await waitFor(() => hasText('This pull request was merged.', pr));
  });

  it('opens the Review tab from "View review details" and gives it focus', async () => {
    await renderApp({ route: INFO_ROUTE });
    const panel = await infoPanel();
    const link = await waitFor(() => named<HTMLButtonElement>('button', 'View review details ↗'));
    expect(hasText('Required review not submitted.', panel)).toBe(true);
    click(link);
    await waitFor(() => document.querySelector('aside[aria-label="Review"]'));
    expect(localStorage.getItem('shell.sidePanelTab')).toBe('"review"');
    // Focus goes to the Review switch, not to the page.
    await waitFor(() =>
      (document.activeElement?.getAttribute('aria-label') ?? '').startsWith('Review'),
    );
    expect(document.activeElement?.getAttribute('aria-pressed')).toBe('true');
  });

  it('opens the list of commits from the commits row', async () => {
    await renderApp({ route: INFO_ROUTE });
    const panel = await infoPanel();
    const row = await waitFor(() =>
      Array.from(panel.querySelectorAll('button')).find((button) =>
        button.textContent.startsWith('3 commits'),
      ),
    );
    const list = panel.querySelector<HTMLElement>('ol[aria-label="Commits"]')!;
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(list.hidden).toBe(true);
    click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(list.hidden).toBe(false);
    const items = Array.from(list.querySelectorAll('li'));
    expect(items.map((item) => item.querySelector('a')?.textContent)).toEqual([
      '065ae1e',
      '5be70a4',
      '3c1b9d2',
    ]);
    expect(items[0]?.textContent).toContain('fix(osint_multi_speed-trap_qr)');
  });

  it('ticks the activity times', async () => {
    await renderApp({ route: INFO_ROUTE });
    const panel = await infoPanel();
    const times = () =>
      Array.from(panel.querySelectorAll('ol[aria-label="Activity"] time')).map(
        (time) => time.textContent,
      );
    expect(times().slice(0, 2)).toEqual(['4m ago', '9m ago']);
    vi.setSystemTime(Date.parse(FIXTURE_NOW) + 2 * 60_000);
    await waitFor(() => times()[1] === '11m ago');
    expect(times()[0]).toBe('6m ago');
  });

  it.each([
    ['critical', ['bg-red', 'bg-orange'], 'Weekly: big prompts may be cut off until'],
    ['ahead-of-pace', ['bg-orange', 'bg-blue'], 'Weekly: at this pace you hit the limit tomorrow'],
    ['under-pace', ['bg-blue', 'bg-blue'], null],
  ] as const)('colours the %s meters', async (scenario, fills, note) => {
    await renderApp({ route: INFO_ROUTE, mock: { infoUsage: scenario } });
    const account = section(await infoPanel(), 'Account');
    await waitFor(() => account.querySelector('[role="img"]'));
    expect(
      Array.from(account.querySelectorAll('[role="img"]')).map((meter) =>
        meter.querySelector('[style*="width"]')?.className.split(' ').at(-1),
      ),
    ).toEqual(fills);
    if (note !== null) expect(hasText(note, account)).toBe(true);
    else expect(hasText('At this pace', account) || hasText('cut off', account)).toBe(false);
  });

  it('says "unknown" for meters without a reading and hides expired ones', async () => {
    await renderApp({ route: INFO_ROUTE, mock: { infoUsage: 'unknown' } });
    let account = section(await infoPanel(), 'Account');
    await waitFor(() => account.querySelector('[role="img"]'));
    expect(
      Array.from(account.querySelectorAll('[role="img"]')).map((meter) =>
        meter.getAttribute('aria-label'),
      ),
    ).toEqual(['Weekly: usage unknown', 'Burst limit: usage unknown']);
    expect(account.querySelector('[style*="width"]')).toBeNull();
    cleanup();

    await renderApp({ route: INFO_ROUTE, mock: { infoUsage: 'expired' } });
    account = section(await infoPanel(), 'Account');
    await waitFor(() => account.querySelector('[role="img"]'));
    expect(
      Array.from(account.querySelectorAll('[role="img"]')).map((meter) =>
        meter.getAttribute('aria-label'),
      ),
    ).toEqual(['5-hour: 40% used, now hour 4 of 5']);
  });

  it('shows the usage error with a retry', async () => {
    await renderApp({ route: INFO_ROUTE, mock: { infoUsage: 'error' } });
    const account = section(await infoPanel(), 'Account');
    const alert = await waitFor(() => account.querySelector('[role="alert"]'), 5000);
    expect(alert.textContent).toBe('Could not load usage: The usage reports could not be read.');
    expect(named('button', 'Try again')).not.toBeNull();
  });

  it('puts the usage in a section of the phone sheet', async () => {
    await renderApp({ route: INFO_ROUTE, mobile: true });
    click(named<HTMLButtonElement>('button', 'Show the session panel')!);
    const sheet = await waitFor(() =>
      document.querySelector<HTMLElement>('[role="dialog"][aria-label="Session panel"]'),
    );
    const usage = await waitFor(() =>
      sheet.querySelector<HTMLElement>('section[aria-label="Usage"]'),
    );
    await waitFor(() => hasText('Now: day 6 of 7 · both reset', usage));
    expect(sheet.querySelector('section[aria-label="Account"]')).toBeNull();
    // The sheet has no branch line above the card: head → base is in the card.
    const pr = section(sheet, 'Pull request');
    expect(hasText('ao/speed-trap/root → main', pr)).toBe(true);
    // Nor a merge row that only says "checking" (V2MobilePanel.html).
    expect(hasText('Checks running', pr)).toBe(true);
    expect(hasText('Checking merge readiness', pr)).toBe(false);
  });
});

describe('Info tab of a project-less chat', () => {
  it('shows no pull request, commits or pull request controls', async () => {
    await renderApp({ route: routeOf('challenge-list') });
    const panel = await waitFor(() => {
      const aside = document.querySelector<HTMLElement>('aside[aria-label="Info"]');
      return aside?.querySelector('section[aria-label="Session"]') ? aside : null;
    });
    expect(panel.querySelector('section[aria-label="Pull request"]')).toBeNull();
    expect(panel.querySelector('section[aria-label="Session controls"]')).toBeNull();
    expect(hasText('Automatically fix CI failures', panel)).toBe(false);
    expect(hasText('Archive on merge', panel)).toBe(false);
    expect(panel.querySelector('section[aria-label="Activity"]')).not.toBeNull();
  });
});

describe('Instructions section', () => {
  async function instructions(): Promise<HTMLElement> {
    const panel = await infoPanel();
    return waitFor(() =>
      panel.querySelector<HTMLElement>('section[aria-label="Instructions"] details') !== null
        ? section(panel, 'Instructions')
        : null,
    );
  }

  it('lists what the agent received beyond the built-in instructions, read-only', async () => {
    await renderApp({ route: INFO_ROUTE });
    const part = await instructions();
    const parts = [...part.querySelectorAll('details > summary')].map((summary) =>
      summary.textContent.trim(),
    );
    expect(parts).toEqual([
      'Built-in instructions (role template)',
      'Organization instructions',
      'Organization context',
      'Project memory',
    ]);
    expect(
      hasText('Run `pnpm lint` before every commit.', part) || hasText('pnpm lint', part),
    ).toBe(true);
    expect(hasText('lua test/test.lua', part)).toBe(true);
    expect(part.querySelector('textarea, input, [contenteditable="true"]')).toBeNull();
    expect(
      hasText(
        'The runner adds the merge and orchestrator lines it had when the session started.',
        part,
      ),
    ).toBe(true);
  });

  it('reads the parts again on focus, and drops them when the read is refused', async () => {
    let reads = 0;
    await renderApp({
      route: INFO_ROUTE,
      respond: (request) => {
        if (!request.pathname.endsWith('/instructions')) return undefined;
        reads++;
        if (reads === 1) return undefined;
        if (reads === 2) {
          return json(200, {
            role: 'worker',
            organization: null,
            context: '',
            memory: '',
            hidden: ['organization'],
          });
        }
        return error(404, 'Not Found', 'Session not found');
      },
    });
    const part = await instructions();
    expect(hasText('pnpm lint', part)).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
      await settle();
    });
    await waitFor(() => hasText('Only organization admins can read these.', part));
    expect(hasText('pnpm lint', part)).toBe(false);
    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
      await settle();
    });
    await waitFor(() => hasText('Could not load the instructions', part));
    expect(part.querySelector('details')).toBeNull();
  });

  it('says which parts the reader may not see, and which the agent did not get', async () => {
    await renderApp({
      route: INFO_ROUTE,
      mock: {
        sessionInstructions: {
          role: 'worker',
          organization: null,
          context: '',
          memory: null,
          hidden: ['organization', 'memory'],
        },
      },
    });
    const part = await instructions();
    expect(hasText('Only organization admins can read these.', part)).toBe(true);
    expect(hasText('Only project members can read it.', part)).toBe(true);
    expect(hasText('This session received none.', part)).toBe(true);
  });
});
