import { HttpException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeGitLab, type FakeProject } from '../../test/fake-gitlab.js';
import { JsonLogger } from '../common/logger.js';
import { PublicRepositoryReader } from './public-repository-reader.js';
import type { SourceControlRegistry } from './source-control-registry.js';

let fake: FakeGitLab;
let open: FakeProject;

function reader(): PublicRepositoryReader {
  const registry = {
    connections: () =>
      Promise.resolve([
        {
          provider: 'gitlab',
          repositoryHost: 'gitlab.example',
          baseUrl: fake.url,
          apiUrl: `${fake.url}/api/v4`,
        },
      ]),
  } as unknown as SourceControlRegistry;
  return new PublicRepositoryReader(registry, new JsonLogger('error'));
}

beforeEach(async () => {
  fake = await FakeGitLab.start();
  open = fake.addProject({ path: 'beam/team/server', visibility: 'public' });
  fake.addProject({ path: 'beam/secret', visibility: 'private' });
  open.issues = [
    {
      id: 501,
      iid: 2,
      title: 'Public bug',
      description: 'Steps',
      state: 'opened',
      labels: ['bug'],
    },
  ];
  fake.addMergeRequest(open, { sourceBranch: 'feature', title: 'Public change' });
});

afterEach(async () => {
  await fake.close();
});

describe('a public GitLab project no connection serves', () => {
  it('reads only the hosts it knows', async () => {
    const public_ = reader();
    expect(await public_.target('https://unknown.example/a/b.git')).toBeNull();
    expect(await public_.target('https://gitlab.example/beam/team/server.git')).toMatchObject({
      provider: 'gitlab',
      repository: { owner: 'beam/team', name: 'server' },
    });
    expect(await public_.target('https://github.com/acme/one')).toMatchObject({
      provider: 'github',
      apiUrl: 'https://api.github.com',
    });
  });

  it('reads a merge request and an issue without a credential', async () => {
    const public_ = reader();
    const target = (await public_.target('https://gitlab.example/beam/team/server.git'))!;
    const signal = AbortSignal.timeout(5000);
    const { details, files } = await public_.pullRequest(target, 1, signal);
    expect(details).toMatchObject({ number: 1, title: 'Public change' });
    expect(files).toBeNull();
    expect(await public_.issue(target, 2, signal)).toMatchObject({
      key: '#2',
      title: 'Public bug',
      body: 'Steps',
      labels: ['bug'],
      author: 'reporter',
      commentCount: 3,
    });
    open.issues!.push({
      id: 502,
      iid: 3,
      title: 'Done',
      description: '',
      state: 'closed',
      labels: [],
    });
    // GitLab has no "not planned": closed is completed.
    expect(await public_.issue(target, 3, signal)).toMatchObject({ closedAs: 'completed' });
    expect(fake.anonymousReads).toBe(3);
  });

  it('says not found or private, never more, for a private project', async () => {
    const public_ = reader();
    const target = (await public_.target('https://gitlab.example/beam/secret.git'))!;
    const error = await public_
      .issue(target, 1, AbortSignal.timeout(5000))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(404);
    expect((error as HttpException).message).toContain('private: connect the repository');
  });
});
