import { WEB_BUILD_HEADER } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiJson,
  ApiRequestError,
  needsReloadAfterUpdate,
  RELOAD_AFTER_UPDATE_MESSAGE,
  type ResponseSchema,
} from './http';
import { isNewVersionAvailable, noteServerBuild, resetWebBuildForTests } from './web-build';

/** Accepts `{ name: string }` only, as a page's strict parser would. */
const Schema: ResponseSchema<{ name: string }> = {
  parse(value) {
    if (typeof value === 'object' && value !== null && 'name' in value) {
      const { name } = value;
      if (typeof name === 'string') return { name };
    }
    throw new Error('not the expected shape');
  },
};

/**
 * Answers every request with a body and, when given, a build header.
 *
 * @param body - The JSON body.
 * @param build - The `x-orch-build` value, or undefined for none.
 * @param status - The HTTP status.
 */
function serve(body: unknown, build?: string, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: {
            'Content-Type': 'application/json',
            ...(build === undefined ? {} : { [WEB_BUILD_HEADER]: build }),
          },
        }),
      ),
    ),
  );
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}

beforeEach(() => {
  resetWebBuildForTests('build-a');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetWebBuildForTests(null);
});

describe('the server build on API answers', () => {
  it('flags a newer version when the header differs, on a success or an error', async () => {
    serve({ name: 'ok' }, 'build-a');
    await apiJson('GET', '/api/x', Schema);
    expect(isNewVersionAvailable()).toBe(false);

    serve({ message: 'Unauthorized' }, 'build-b', 401);
    expect(await failure(apiJson('GET', '/api/x', Schema))).toBeInstanceOf(ApiRequestError);
    expect(isNewVersionAvailable()).toBe(true);
  });

  it('ignores an answer without the header, and a value that is not an id', async () => {
    serve({ name: 'ok' });
    await apiJson('GET', '/api/x', Schema);
    serve({ name: 'ok' }, 'not an id/../');
    await apiJson('GET', '/api/x', Schema);
    expect(isNewVersionAvailable()).toBe(false);
  });

  it('never flags in a bundle without a build id (development)', () => {
    resetWebBuildForTests(null);
    noteServerBuild('build-b');
    expect(isNewVersionAvailable()).toBe(false);
  });

  it('stays flagged when another server answers with this build again', () => {
    noteServerBuild('build-b');
    noteServerBuild('build-a');
    noteServerBuild(null);
    expect(isNewVersionAvailable()).toBe(true);
  });
});

describe('a response this tab cannot read', () => {
  it('asks for a reload when the server runs another build', async () => {
    serve({ renamed: 'new shape' }, 'build-b');
    const error = await failure(apiJson('GET', '/api/usage', Schema));
    expect(error).toMatchObject({ message: RELOAD_AFTER_UPDATE_MESSAGE, status: 0 });
    expect(needsReloadAfterUpdate(error)).toBe(true);
  });

  it('keeps the contract error when the builds are the same, or unknown', async () => {
    serve({ renamed: 'new shape' }, 'build-a');
    const same = await failure(apiJson('GET', '/api/usage', Schema));
    expect(same).toMatchObject({ message: 'Unexpected response from GET /api/usage' });
    expect(needsReloadAfterUpdate(same)).toBe(false);

    serve({ renamed: 'new shape' });
    expect(await failure(apiJson('GET', '/api/usage', Schema))).toMatchObject({
      message: 'Unexpected response from GET /api/usage',
    });
  });
});
