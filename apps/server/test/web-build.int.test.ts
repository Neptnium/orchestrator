// The build id of the served web app on every API answer (`x-orch-build`),
// errors included, so that a tab left open on an older bundle asks to reload.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WEB_BUILD_HEADER, WEB_BUILD_ID_FILE } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ApiClient } from './harness.js';
import {
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const BUILD = 'mkz1x2-0a1b2c3d';
let test: SettingsTestServer;
let webDist: string;

beforeAll(async () => {
  webDist = await mkdtemp(join(tmpdir(), 'orch-web-build-'));
  await writeFile(join(webDist, 'index.html'), '<!doctype html><title>Build test app</title>');
  await writeFile(join(webDist, WEB_BUILD_ID_FILE), `${BUILD}\n`);
  test = await startSettingsServer({ ORCH_WEB_DIST: webDist });
});

afterAll(async () => {
  try {
    await stopSettingsServer(test);
  } finally {
    await rm(webDist, { recursive: true, force: true });
  }
});

it('sends the web build on API answers, errors included', async () => {
  const anonymous = new ApiClient(test.server.url);
  const answers = [
    await test.api.request('GET', '/api/auth/me'),
    await anonymous.request('GET', '/api/auth/me'),
    await test.api.request('GET', '/api/no-such-route'),
    await test.api.request('PUT', '/api/organizations/not-an-id/policies/agents', {}),
  ];
  expect(answers.map(({ status }) => status)).toEqual([200, 401, 404, 400]);
  for (const answer of answers) expect(answer.headers.get(WEB_BUILD_HEADER)).toBe(BUILD);
});

it('does not send it with the web app itself', async () => {
  const page = await fetch(new URL('/settings/agents', test.server.url));
  expect(page.status).toBe(200);
  expect(page.headers.get(WEB_BUILD_HEADER)).toBeNull();
  // The page carries the tab's build id: it is revalidated on every load,
  // never cached as immutable like the hashed assets.
  expect(page.headers.get('cache-control')).toBe('no-cache');
  const direct = await fetch(new URL('/index.html', test.server.url));
  expect(direct.headers.get('cache-control')).toBe('no-cache');
});
