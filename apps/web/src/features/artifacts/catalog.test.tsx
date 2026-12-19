// @vitest-environment jsdom
import { ARTIFACT_CATALOG_PATH } from '@app/protocol';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { button, cleanup, click, focused, press, queryByRole } from '../../../test/dom';
import { catalogArtifacts } from '../../../test/fixtures/v2/artifacts/fixtures';
import { error, json } from '../../../test/fixtures/v2/responses';
import { project } from '../../../test/fixtures/v2/shared/project';
import { workerBySlug } from '../../../test/fixtures/v2/shared/sessions';

const route = '/artifact-catalog';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function select(label: string, option: string) {
  click(button(label));
  click(await waitFor(() => named('[role="menuitemradio"]', option)));
}

it('filters by project, session, name and media type and clears an empty result', async () => {
  const calls: URLSearchParams[] = [];
  await renderApp({
    route,
    respond: ({ pathname, searchParams }) => {
      if (pathname === ARTIFACT_CATALOG_PATH) calls.push(searchParams);
      return undefined;
    },
  });
  await waitFor(() => button('Preview radar-crop.webp'));
  expect(hasText('Weather archive')).toBe(true);
  await select('Project: All projects', project.name);
  const elf = workerBySlug('elf-run').summary;
  await select('Session: All sessions', elf.title ?? elf.name);
  await select('Type: All types', 'Markdown');
  const search = await waitFor(() => named<HTMLInputElement>('input', 'Search artifacts'));
  typeInto(search, 'TRIAGE');
  await waitFor(() => calls.at(-1)?.get('name') === 'TRIAGE');
  expect(Object.fromEntries(calls.at(-1) ?? [])).toEqual({
    projectId: project.id,
    sessionId: elf.id,
    mediaType: 'text/markdown',
    name: 'TRIAGE',
  });
  expect(document.querySelectorAll('ul[aria-label="Artifacts"] li')).toHaveLength(1);
  typeInto(search, 'missing file');
  await waitFor(() => hasText('No matches'));
  click(button('Clear filters'));
  await waitFor(() => button('Preview radar-crop.webp'));
});

it('debounces filename edits and retains the gallery while the search is pending', async () => {
  const [triage, other] = catalogArtifacts;
  if (!triage || !other) throw new Error('Two artifacts are required');
  let release: (response: ReturnType<typeof json>) => void = () => undefined;
  const pending = new Promise<ReturnType<typeof json>>((resolve) => {
    release = resolve;
  });
  const searches: string[] = [];
  await renderApp({
    route,
    respond: ({ pathname, searchParams }) => {
      const name = searchParams.get('name');
      if (pathname !== ARTIFACT_CATALOG_PATH || name === null) return undefined;
      searches.push(name);
      return pending;
    },
  });
  await waitFor(() => button(`Preview ${other.name}`));
  const search = await waitFor(() => named<HTMLInputElement>('input', 'Search artifacts'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  typeInto(search, 't');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  typeInto(search, 'triage');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(249);
  });
  expect(searches).toEqual([]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  vi.useRealTimers();

  await waitFor(() => searches.length === 1);
  expect(searches).toEqual(['triage']);
  expect(button(`Preview ${other.name}`)).toBeTruthy();
  expect(hasText('Loading artifacts')).toBe(false);
  release(json(200, { artifacts: [triage], nextCursor: null }));
  await waitFor(() => named('button', `Preview ${other.name}`) === null);
  expect(button(`Preview ${triage.name}`)).toBeTruthy();
});

it('uses an icon for large image tiles and loads the image in the opened preview', async () => {
  const image = catalogArtifacts.find(({ mediaType }) => mediaType.startsWith('image/'));
  if (!image) throw new Error('An image artifact is required');
  const small = { ...image, size: 4 * 1024 * 1024 };
  const large = {
    ...small,
    id: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f',
    name: 'large-image.webp',
    size: small.size + 1,
  };
  await renderApp({ route, mock: { catalogArtifacts: [small, large] } });

  const card = await waitFor(() => button(`Preview ${large.name}`));
  expect(card.querySelector('img')).toBeNull();
  expect(card.querySelector('svg')).toBeTruthy();
  expect(button(`Preview ${small.name}`).querySelector('img')?.getAttribute('src')).toBe(
    `/api/artifacts/${small.id}/content`,
  );
  click(card);
  const imagePreview = await waitFor(() => document.querySelector('[role="dialog"] img'));
  expect(imagePreview.getAttribute('src')).toBe(`/api/artifacts/${large.id}/content`);
});

it('previews HTML as text and returns focus to the card after closing', async () => {
  await renderApp({ route });
  const trigger = await waitFor(() => button('Preview star-trails-draft.html'));
  trigger.focus();
  click(trigger);
  const preview = await waitFor(() => document.querySelector('[role="dialog"] pre'));
  expect(preview.textContent).toContain('<article><h1>Star trails report</h1>');
  expect(preview.querySelector('h1')).toBeNull();
  expect(document.querySelector('[role="dialog"] iframe')).toBeNull();
  const link = named('a', 'Open in session');
  const artifact = catalogArtifacts.find(({ name }) => name === 'star-trails-draft.html');
  expect(link?.getAttribute('href')).toBe(`/sessions/${artifact?.sessionId}`);
  expect(named('a', 'Download')?.getAttribute('href')).toBe(
    `/api/artifacts/${artifact?.id}/content`,
  );
  press(focused() ?? document.body, 'Escape');
  await waitFor(() => queryByRole('dialog') === null);
  expect(focused()).toBe(trigger);
});

it('honors the server cursor when loading more results', async () => {
  const first = catalogArtifacts[0];
  const next = catalogArtifacts[1];
  if (!first || !next) throw new Error('Two artifacts are required');
  const nextCursor = `${first.createdAt},${first.id}`;
  await renderApp({
    route,
    respond: ({ pathname, searchParams }) =>
      pathname === ARTIFACT_CATALOG_PATH
        ? searchParams.get('before') === nextCursor
          ? json(200, { artifacts: [next], nextCursor: null })
          : json(200, { artifacts: [first], nextCursor })
        : undefined,
  });
  click(await waitFor(() => button('Load more')));
  await waitFor(() => button(`Preview ${next.name}`));
  expect(button(`Preview ${first.name}`)).toBeTruthy();
  expect(named('button', 'Load more')).toBeNull();
});

it('shows loading, failure and empty states', async () => {
  let release: (response: ReturnType<typeof error>) => void = () => undefined;
  const pending = new Promise<ReturnType<typeof error>>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  await renderApp({
    route,
    mock: { catalogArtifacts: [] },
    respond: ({ pathname }) => {
      if (pathname !== ARTIFACT_CATALOG_PATH) return undefined;
      calls += 1;
      return calls === 1 ? pending : undefined;
    },
  });
  await waitFor(() => hasText('Loading artifacts'));
  release(error(503, 'Unavailable', 'Offline'));
  await waitFor(() => hasText('Offline'));
  click(button('Retry'));
  await waitFor(() => hasText('No artifacts yet'));
});

it('opens the catalog from the project Artifacts page with that project selected', async () => {
  await renderApp({ route: '/artifacts' });
  click(await waitFor(() => named('a', 'Browse catalog')));
  await waitFor(() => button(`Project: ${project.name}`));
  await waitFor(() => button('Preview triage.md'));
  expect(named('button', 'Preview radar-crop.webp')).toBeNull();
});

it.each([
  ['invalid', workerBySlug('elf-run').summary.id, 'sessionId'],
  [project.id, 'invalid', 'projectId'],
])(
  'keeps the valid scope in a link with project %s and session %s',
  async (projectId, sessionId, key) => {
    const calls: URLSearchParams[] = [];
    await renderApp({
      route: `${route}?projectId=${projectId}&sessionId=${sessionId}`,
      respond: ({ pathname, searchParams }) => {
        if (pathname === ARTIFACT_CATALOG_PATH) calls.push(searchParams);
        return undefined;
      },
    });
    await waitFor(() => calls[0]);
    expect(Object.fromEntries(calls[0] ?? [])).toEqual({
      [key]: key === 'projectId' ? projectId : sessionId,
    });
  },
);

it('opens the unfiltered catalog from the command palette', async () => {
  await renderApp({ route: '/artifacts' });
  press(document.body, 'k', { ctrlKey: true });
  const input = await waitFor(() =>
    document.querySelector<HTMLInputElement>('[role="dialog"] input'),
  );
  typeInto(input, 'Go to Artifacts');
  const item = await waitFor(() => named('[role="option"]', 'Go to Artifacts'));
  click(item);
  await waitFor(() => button('Project: All projects'));
  await waitFor(() => button('Preview radar-crop.webp'));
});
