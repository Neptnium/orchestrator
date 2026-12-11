/*
 * V2 sample content (docs/design/v2/SPEC.md): the account, the cctf-2 project,
 * the worker sessions of SPEC's table and their events, and a mock of the API
 * built on them. Plain data and pure functions with erasable types only, so
 * the screenshot harness (scripts/screenshots.mjs) imports them with Node's
 * type stripping and the unit tests validate them with the protocol schemas.
 */
export { account } from './account.ts';
export { FIXTURE_NOW, fixtureId, fixtureTime } from './ids.ts';
export { drivers, mockApiResponse, sessionStreams } from './mock-api.ts';
export type {
  MockApiOptions,
  MockRequest,
  MockResponse,
  SessionStreamFixture,
} from './mock-api.ts';
export { project, projectRecord } from './project.ts';
export type { V2ProjectFixture } from './project.ts';
export { sessionDetail, sessionEvents, workerBySlug, workers } from './sessions.ts';
export type { V2Stage, V2WorkerFixture } from './sessions.ts';
