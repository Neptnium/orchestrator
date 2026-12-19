import {
  PinResourceSchema,
  ReorderPinsSchema,
  SidebarPinsSchema,
  type Pin,
  type SidebarPins,
} from '@app/protocol';
import type { FixtureContribution, MockRequest } from '../contracts.ts';
import { json, noContent } from '../responses.ts';
import { FIXTURE_NOW, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import { workerBySlug, workers } from '../shared/sessions.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Pin records visible for this sidebar scenario. */
    sidebarPins?: Pin[];
  }
}

const emptyPins = SidebarPinsSchema.parse({ pins: [], sessions: [] });
const pinnedWorkers = [workerBySlug('santa-badge'), workerBySlug('star-trails')];
const sample = SidebarPinsSchema.parse({
  pins: [
    { kind: 'project', id: project.id, pinnedAt: FIXTURE_NOW, position: null },
    ...pinnedWorkers.map(({ summary }, index) => ({
      kind: 'session' as const,
      id: summary.id,
      pinnedAt: fixtureTime(index),
      position: null,
    })),
  ],
  sessions: pinnedWorkers.map(({ summary }) => summary),
});

/** Personal pins displayed in the desktop and phone sidebar screenshots. */
export const exampleSidebarPins = sample.pins;

function sidebarPins(pins: Pin[]): SidebarPins {
  return {
    pins,
    sessions: workers.flatMap(({ summary }) => {
      const pin = pins.find((entry) => entry.kind === 'session' && entry.id === summary.id);
      return pin === undefined ? [] : [{ ...summary, pinnedAt: pin.pinnedAt }];
    }),
  };
}

function resourceUpdate(request: MockRequest, pins: Pin[]) {
  const [, , , kind, id] = request.pathname.split('/');
  const resource = PinResourceSchema.parse({ kind, id });
  const held = pins.find((pin) => pin.kind === resource.kind && pin.id === resource.id);
  if (request.method === 'PUT') {
    return held === undefined
      ? [...pins, { ...resource, pinnedAt: FIXTURE_NOW, position: null }]
      : pins;
  }
  return pins.filter((pin) => pin !== held);
}

export default {
  samples: [
    { name: 'empty personal pins', schema: SidebarPinsSchema, value: emptyPins },
    { name: 'pinned projects and sessions', schema: SidebarPinsSchema, value: sample },
  ],
  routes: [
    {
      method: 'GET',
      path: '/api/pins',
      respond: (_request, { sidebarPins: pins = [] }) => json(200, sidebarPins(pins)),
    },
    ...(['PUT', 'DELETE'] as const).map(
      (method) =>
        ({
          method,
          path: /^\/api\/pins\/(project|session)\/[^/]+$/,
          respond: noContent,
          update: (response, request, { sidebarPins: pins = [] }) =>
            response.status === 204 ? { sidebarPins: resourceUpdate(request, pins) } : {},
        }) satisfies NonNullable<FixtureContribution['routes']>[number],
    ),
    {
      method: 'PATCH',
      path: '/api/pins/order',
      respond: noContent,
      update: (response, request, { sidebarPins: pins = [] }) => {
        if (response.status !== 204) return {};
        const { kind, ids } = ReorderPinsSchema.parse(request.body);
        const positions = new Map(ids.map((id, position) => [id, position]));
        return {
          sidebarPins: pins.map((pin) =>
            pin.kind === kind && positions.has(pin.id)
              ? { ...pin, position: positions.get(pin.id)! }
              : pin,
          ),
        };
      },
    },
  ],
} satisfies FixtureContribution;
