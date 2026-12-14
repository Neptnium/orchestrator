import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeGitHub } from '../../test/fake-github.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { GitHubAppClient } from './github-app-client.js';

let fake: FakeGitHub;
const registered: string[] = [];

function client(): GitHubAppClient {
  return new GitHubAppClient({
    apiUrl: fake.url,
    userAgent: 'test',
    registerSecret: (value) => registered.push(value),
    http: { maxRetries: 0, sleep: () => Promise.resolve() },
  });
}

/** Everything a failure exposes: its message, its stack and its serialization. */
async function failureText(call: Promise<unknown>): Promise<{ error: GitHostError; text: string }> {
  const error = await call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (caught: unknown) => caught,
  );
  if (!(error instanceof GitHostError)) throw error;
  return { error, text: `${error.message} ${error.stack ?? ''} ${JSON.stringify(error)}` };
}

beforeEach(async () => {
  fake = await FakeGitHub.start();
  registered.length = 0;
});

afterEach(async () => {
  await fake.close();
});

describe('GitHubAppClient.convertManifest', () => {
  it('registers the new App secrets before it returns them', async () => {
    const code = fake.createManifestCode({ name: 'An App', url: 'https://orch.example' });
    const app = await client().convertManifest(code);
    expect(registered).toEqual(expect.arrayContaining([app.privateKey, app.clientSecret]));
  });

  it('treats an empty webhook secret as absent', async () => {
    fake.failNext({
      path: /^\/app-manifests\//,
      status: 201,
      body: {
        id: 1,
        slug: 'local-app',
        name: 'Local App',
        html_url: 'https://github.example/apps/local-app',
        pem: fake.privateKeyPem,
        webhook_secret: '',
      },
    });
    const app = await client().convertManifest('synthetic-code');
    expect(app.webhookSecret).toBeNull();
  });

  it('never names the code in a failure: an unconsumed code is still a credential', async () => {
    const code = fake.createManifestCode({ name: 'An App', url: 'https://orch.example' });
    for (const fault of [{ reset: true }, { status: 502 }, { status: 422 }]) {
      fake.failNext({ path: /^\/app-manifests\//, ...fault });
      const { text } = await failureText(client().convertManifest(code));
      expect(text).not.toContain(code);
      expect(text).toContain('/app-manifests/');
    }
    // Refused by GitHub (unknown or used code): the same.
    const { error, text } = await failureText(client().convertManifest('a0b1c2d3e4f5a6b7c8d9'));
    expect(error.kind).toBe('not_found');
    expect(text).not.toContain('a0b1c2d3e4f5a6b7c8d9');
  });
});
