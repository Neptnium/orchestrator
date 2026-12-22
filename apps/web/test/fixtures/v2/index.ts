/*
 * Compatibility exports for existing fixture consumers. New consumers can
 * import data from its owner. The harness discovers routes and stream fixtures
 * independently of these exports.
 */
export { account } from './auth/account.ts';
export {
  LONG_TITLE,
  boardProjectStreams,
  derivedState,
  emptyProject,
  stateWorkers,
  statesProject,
} from './board/data.ts';
export type { StateWorkerFixture } from './board/data.ts';
export type {
  MockApiOptions,
  MockRequest,
  MockResponse,
  SessionStreamFixture,
} from './contracts.ts';
export { mockApiResponse, updateMockScenario } from './mock-api.ts';
export { CREATED_PROJECT_ID, createdProject } from './projects/mutations.ts';
export { projectSnapshot } from './projects/project-streams.ts';
export {
  drivers,
  neverProbedDrivers,
  olderCatalogDrivers,
  uploadedAttachment,
} from './session/composer/catalog.ts';
export {
  composerSessionBySlug,
  composerSessions,
  queuedAttachment,
} from './session/composer/data.ts';
export type { ComposerSessionFixture } from './session/composer/data.ts';
export { CREATED_SESSION_ID, createdSession } from './session/mutations.ts';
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
} from './session/panels/files/workspace.ts';
export { FIXTURE_NOW, fixtureId, fixtureTime } from './shared/ids.ts';
export { project, projectRecord } from './shared/project.ts';
export type { V2ProjectFixture } from './shared/project.ts';
export {
  archivedWorkers,
  board,
  sessionDetail,
  sessionEvents,
  workerBySlug,
  workers,
} from './shared/sessions.ts';
export type { V2Stage, V2WorkerFixture } from './shared/sessions.ts';
export { eventStreams, projectStreams, sessionStreams } from './streams.ts';
