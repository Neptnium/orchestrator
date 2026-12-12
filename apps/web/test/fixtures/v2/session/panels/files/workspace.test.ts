import {
  WorkspaceApiErrorSchema,
  WorkspaceFileSchema,
  WorkspaceGitSummarySchema,
  WorkspaceListingSchema,
  joinWorkspacePath,
  type WorkspaceListing,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  BINARY_FILE,
  MODIFIED_FILE,
  NEW_FILE,
  TRUNCATED_FILE,
  mockApiResponse,
  sessionDetail,
  workerBySlug,
  type MockResponse,
} from '../../../index';

/**
 * Calls a workspace route of the mock API.
 *
 * @param slug - Fixture session.
 * @param route - `tree`, `file` or `git`.
 * @param path - `path` query parameter, if any.
 * @returns The answer.
 */
function call(slug: string, route: string, path?: string): MockResponse {
  const id = workerBySlug(slug).summary.id;
  const searchParams = new URLSearchParams(path === undefined ? {} : { path });
  return mockApiResponse(
    { method: 'GET', pathname: `/api/sessions/${id}/workspace/${route}`, searchParams },
    { authenticated: true },
  );
}

/**
 * Lists a directory of the sleigh-bus workspace (the files mockup's session).
 *
 * @param path - Directory.
 * @returns The listing.
 */
function list(path: string): WorkspaceListing {
  const answer = call('sleigh-bus', 'tree', path);
  expect(answer.status).toBe(200);
  return WorkspaceListingSchema.parse(JSON.parse(answer.body));
}

describe('V2 workspace fixtures', () => {
  it('list the cctf-2 root like V2WorkerFiles.html, directories first in UTF-16 order', () => {
    const root = list('');
    expect(root.entries.map((entry) => entry.name)).toEqual([
      '.claude',
      '.github',
      '.venv',
      'challenges',
      'infra',
      'tools',
      '.gitattributes',
      '.gitignore',
      '.sops.yaml',
      'CLAUDE.md',
      'CONTRIBUTING.md',
      'README.md',
      'RULES.md',
      'SCORING.md',
      'game.toml',
    ]);
    expect(root.entries.find((e) => e.name === 'README.md')?.git).toBe('modified');
    expect(root.entries.find((e) => e.name === '.venv')?.git).toBe('ignored');
    expect(root.entries.find((e) => e.name === 'challenges')?.git).toBe('modified');
  });

  it('are valid through every directory, with sizes for files only', () => {
    const pending = [''];
    let files = 0;
    while (pending.length > 0) {
      const path = pending.pop()!;
      const listing = list(path);
      expect(WorkspaceListingSchema.parse(listing)).toEqual(listing);
      for (const entry of listing.entries) {
        const child = joinWorkspacePath(path, entry.name);
        if (entry.type === 'directory') {
          expect(entry.size).toBeNull();
          pending.push(child);
        } else {
          files += 1;
          const file = WorkspaceFileSchema.parse(
            JSON.parse(call('sleigh-bus', 'file', child).body),
          );
          expect(file.size).toBe(entry.size);
          expect(file.git).toBe(entry.git);
        }
      }
    }
    expect(files).toBeGreaterThan(20);
  });

  it('have a new and a modified file, counted by the git summary', () => {
    const file = (path: string) =>
      WorkspaceFileSchema.parse(JSON.parse(call('sleigh-bus', 'file', path).body));
    expect(file(NEW_FILE).git).toBe('new');
    expect(file(MODIFIED_FILE).git).toBe('modified');
    const summary = WorkspaceGitSummarySchema.parse(JSON.parse(call('sleigh-bus', 'git').body));
    expect(summary).toMatchObject({
      isRepository: true,
      branch: 'ao/challenge-ideas/root',
      changes: { modified: 1, new: 1, deleted: 0, conflicted: 0 },
      changedFiles: 2,
    });
  });

  it('have a cut text file and a binary file', () => {
    const cut = WorkspaceFileSchema.parse(
      JSON.parse(call('sleigh-bus', 'file', TRUNCATED_FILE).body),
    );
    expect(cut.kind).toBe('text');
    expect(cut.truncated).toBe(true);
    expect(cut.size).toBeGreaterThan(new TextEncoder().encode(cut.content ?? '').length);
    const png = WorkspaceFileSchema.parse(JSON.parse(call('sleigh-bus', 'file', BINARY_FILE).body));
    expect(png).toMatchObject({ kind: 'binary', content: null, truncated: false });
  });

  it('answer errors with the workspace error body and status', () => {
    const missing = call('sleigh-bus', 'file', 'nope.md');
    expect(missing.status).toBe(404);
    expect(WorkspaceApiErrorSchema.parse(JSON.parse(missing.body)).code).toBe('not_found');
    expect(
      WorkspaceApiErrorSchema.parse(JSON.parse(call('sleigh-bus', 'tree', 'README.md').body)).code,
    ).toBe('not_a_directory');
    expect(
      WorkspaceApiErrorSchema.parse(JSON.parse(call('sleigh-bus', 'file', 'infra').body)).code,
    ).toBe('not_a_file');
    expect(
      WorkspaceApiErrorSchema.parse(JSON.parse(call('sleigh-bus', 'tree', '../etc').body)).code,
    ).toBe('invalid_request');
    const timeout = call('santa-badge', 'tree');
    expect(timeout.status).toBe(504);
    expect(WorkspaceApiErrorSchema.parse(JSON.parse(timeout.body)).code).toBe('timeout');
  });

  it('give the project-less chat an empty workspace outside any repository', () => {
    const listing = WorkspaceListingSchema.parse(JSON.parse(call('challenge-list', 'tree').body));
    expect(listing.entries).toEqual([]);
    const summary = WorkspaceGitSummarySchema.parse(JSON.parse(call('challenge-list', 'git').body));
    expect(summary.isRepository).toBe(false);
    expect(sessionDetail(workerBySlug('challenge-list')).projectId).toBeNull();
  });
});
