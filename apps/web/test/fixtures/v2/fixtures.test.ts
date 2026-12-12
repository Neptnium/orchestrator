import { ProjectSnapshotSchema, SessionDetailSchema, SessionEventSchema } from '@app/protocol';
import { expect, it } from 'vitest';
import { fixtureContributions } from './discovery';

const samples = fixtureContributions.flatMap(({ samples }) => samples ?? []);
const sessions = fixtureContributions.flatMap(({ sessionStreams }) =>
  Object.entries(sessionStreams?.() ?? {}),
);
const projects = fixtureContributions.flatMap(({ projectStreams }) =>
  Object.entries(projectStreams?.() ?? {}),
);

it.each(samples)('validates the $name fixture', ({ schema, value }) => {
  expect(schema.parse(value)).toEqual(value);
});

it.each(sessions)('validates session stream %s', (id, { status, events }) => {
  expect(SessionDetailSchema.parse(status)).toEqual(status);
  expect(SessionEventSchema.array().parse(events)).toEqual(events);
  expect(status.id).toBe(id);
});

it.each(projects)('validates project stream %s', (_scope, snapshot) => {
  expect(ProjectSnapshotSchema.parse(snapshot)).toEqual(snapshot);
});

it('has unique mock routes and stream keys', () => {
  const routes = fixtureContributions.flatMap(({ routes }) => routes ?? []);
  const keys = routes.map(({ method, path }) => `${method ?? '*'} ${path.toString()}`);
  expect(new Set(keys).size).toBe(keys.length);
  expect(new Set(sessions.map(([id]) => id)).size).toBe(sessions.length);
  expect(new Set(projects.map(([scope]) => scope)).size).toBe(projects.length);
});
