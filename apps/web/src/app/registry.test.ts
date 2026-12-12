import { createRoute } from '@tanstack/react-router';
import { expect, it } from 'vitest';
import { routeTree } from '../router';
import { rootRoute } from '../routes/root';
import { buildRegistry, type FeatureRegistration } from './registration';
import { shellExtensions, shellRoutes } from './registry';
import { shellRoute } from './shell-route';

// Captured from the handwritten route tree and signed-in layout before discovery.
const legacy = {
  dialogs: ['NewTaskDialog', 'ProjectDialogs'],
  navItems: [],
  rootRoutes: [
    ['/login', '/login'],
    ['/dev/composer', '/dev/composer'],
    ['/shell', '/'],
    ['/dev/ui', '/dev/ui'],
  ],
  shellRoutes: [
    ['/shell/', '/'],
    ['/shell/sessions/$sessionId', '/sessions/$sessionId'],
    ['/shell/projects/$projectId', '/projects/$projectId'],
    ['/shell/archived', '/archived'],
    ['/shell/projects/$projectId/board', '/projects/$projectId/board'],
  ],
  sidePanelTabs: ['info', 'files'],
  sidebarFooter: ['account'],
  sidebarSections: ['sessions', 'projects'],
  topBarActions: ['new-task', 'project-task'],
};

it('keeps the original routes, extensions and mounted dialogs in order', () => {
  const actual = {
    rootRoutes: routeTree.children?.map((route) => [route.id, route.fullPath]) ?? [],
    shellRoutes: shellRoutes.map((route) => [route.id, route.fullPath]),
    navItems: shellExtensions.navItems.map(({ id }) => id),
    sidebarSections: shellExtensions.sidebarSections.map(({ id }) => id),
    sidebarFooter: shellExtensions.sidebarFooter.map(({ id }) => id),
    topBarActions: shellExtensions.topBarActions.map(({ id }) => id),
    sidePanelTabs: shellExtensions.sidePanelTabs.map(({ id }) => id),
    dialogs: shellExtensions.dialogs.map(({ Component }) => Component.name),
  };

  // Additional features can add entries without changing the historical snapshot.
  for (const [key, entries] of Object.entries(legacy)) {
    const ids = entries.map((entry) => (typeof entry === 'string' ? entry : entry[0]));
    const current = actual[key as keyof typeof actual];
    expect(
      current.filter((entry) => ids.includes(typeof entry === 'string' ? entry : entry[0])),
      key,
    ).toEqual(entries);
  }
});

const section = { id: 'sessions', Component: () => null, order: 10 };

it('rejects duplicate extension ids', () => {
  expect(() =>
    buildRegistry([
      { sidebarSections: [section] },
      { sidebarSections: [{ ...section, order: 20 }] },
    ]),
  ).toThrow('Duplicate id in sidebarSections: sessions');
});

it('rejects duplicate paths even when the routes have different parents', () => {
  const publicPage = createRoute({ getParentRoute: () => rootRoute, path: '/example' });
  const shellPage = createRoute({ getParentRoute: () => shellRoute, path: '/example/' });
  expect(() =>
    buildRegistry([
      { publicRoutes: [{ route: publicPage, order: 10 }] },
      { shellRoutes: [{ route: shellPage, order: 10 }] },
    ]),
  ).toThrow('Duplicate route path: /example');
});

it('rejects duplicate pathless route ids', () => {
  const page = createRoute({ getParentRoute: () => rootRoute, id: 'example' });
  expect(() =>
    buildRegistry([
      {
        publicRoutes: [
          { route: page, order: 10 },
          { route: page, order: 20 },
        ],
      },
    ]),
  ).toThrow('Duplicate id in publicRoutes: /example');
});

it('requires an explicit order on every contribution', () => {
  const feature = { sidebarSections: [{ id: section.id, Component: section.Component }] };
  expect(() => buildRegistry([feature as unknown as FeatureRegistration])).toThrow(
    'Missing or invalid order in sidebarSections: sessions',
  );
});
