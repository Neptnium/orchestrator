/*
 * V2 sample content (docs/design/v2/SPEC.md): the account, the cctf-2 project
 * and its board, the worker sessions of SPEC's table and their events, an
 * archived session, the project stream snapshots, and a mock of the API
 * built on them. Every object goes through its protocol
 * schema, so defaults apply and a protocol change that breaks them fails at
 * load. The screenshot harness (scripts/screenshots.mjs) loads them with
 * Vite's module runner, which resolves `@app/protocol` like the app does.
 */
export { account } from './account.ts';
export {
  LONG_TITLE,
  boardProjectStreams,
  derivedState,
  emptyProject,
  stateWorkers,
  statesProject,
} from './board.ts';
export type { StateWorkerFixture } from './board.ts';
export { composerSessionBySlug, composerSessions, queuedAttachment } from './composer.ts';
export type { ComposerSessionFixture } from './composer.ts';
export { FIXTURE_NOW, fixtureId, fixtureTime } from './ids.ts';
export {
  CREATED_PROJECT_ID,
  CREATED_SESSION_ID,
  createdProject,
  createdSession,
  drivers,
  mockApiResponse,
  sessionStreams,
  uploadedAttachment,
} from './mock-api.ts';
export type {
  MockApiOptions,
  MockRequest,
  MockResponse,
  SessionStreamFixture,
} from './mock-api.ts';
export { project, projectRecord } from './project.ts';
export { projectSnapshot, projectStreams } from './project-streams.ts';
export type { V2ProjectFixture } from './project.ts';
export {
  archivedWorkers,
  board,
  sessionDetail,
  sessionEvents,
  workerBySlug,
  workers,
} from './sessions.ts';
export type { V2Stage, V2WorkerFixture } from './sessions.ts';
export {
  BINARY_FILE,
  MODIFIED_FILE,
  NEW_FILE,
  TRUNCATED_FILE,
  workspaceError,
  workspaceFile,
  workspaceGitSummary,
  workspaceListing,
  workspaceResponse,
} from './workspace.ts';
