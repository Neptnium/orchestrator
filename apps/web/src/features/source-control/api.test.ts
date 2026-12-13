// @vitest-environment jsdom
import {
  SOURCE_CONTROL_ERROR_CODES,
  SOURCE_CONTROL_ERROR_HTTP_STATUS,
  type SourceControlErrorCode,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../lib/http';
import { ENCRYPTION_KEY_FIX_TEXT } from '../project-settings/encryption-key';
import {
  ADMIN_REQUIRED_TEXT,
  browserNavigation,
  GITHUB_APP_MANIFEST_FORM_PATH,
  gitHubManifestFormUrl,
  isAdminRequired,
  isMissingRoute,
  MISSING_ROUTES_TEXT,
  sourceControlErrorCode,
  sourceControlErrorText,
} from './api';

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * A refused source control request, as `apiJson` throws it.
 *
 * @param code - The error code.
 * @param message - The server's message.
 * @returns The error.
 */
function refused(code: SourceControlErrorCode, message = 'details'): ApiRequestError {
  const status = SOURCE_CONTROL_ERROR_HTTP_STATUS[code];
  return new ApiRequestError(message, status, {
    statusCode: status,
    error: 'Error',
    message,
    code,
  });
}

describe('errors', () => {
  it('reads the code of a source control error, and nothing from another body', () => {
    expect(sourceControlErrorCode(refused('limit_reached'))).toBe('limit_reached');
    expect(sourceControlErrorCode(new ApiRequestError('x', 409, { message: 'x' }))).toBeNull();
    expect(sourceControlErrorCode(new Error('x'))).toBeNull();
  });

  it('tells a missing route (no code, or 501) from a missing connection', () => {
    const nest404 = new ApiRequestError('Cannot GET', 404, {
      statusCode: 404,
      error: 'Not Found',
      message: 'Cannot GET /api/source-control/options',
    });
    expect(isMissingRoute(nest404)).toBe(true);
    expect(isMissingRoute(new ApiRequestError('Not implemented', 501))).toBe(true);
    expect(isMissingRoute(refused('not_found'))).toBe(false);
    expect(isMissingRoute(new Error('x'))).toBe(false);
    expect(isAdminRequired(refused('admin_required'))).toBe(true);
    expect(isAdminRequired(refused('not_found'))).toBe(false);
  });

  it('has a message for every code, and the server’s words where they say more', () => {
    for (const code of SOURCE_CONTROL_ERROR_CODES) {
      expect(sourceControlErrorText(refused(code, 'Server words'))).not.toBe('');
    }
    expect(sourceControlErrorText(refused('admin_required'))).toBe(ADMIN_REQUIRED_TEXT);
    expect(sourceControlErrorText(refused('limit_reached', '20 connections'))).toBe(
      'Limit reached: 20 connections',
    );
    expect(sourceControlErrorText(refused('already_connected', 'gitlab.com is connected'))).toBe(
      'Already connected: gitlab.com is connected',
    );
    expect(sourceControlErrorText(refused('encryption_key_missing'))).toContain(
      'ORCH_ENVIRONMENT_KEY',
    );
    expect(sourceControlErrorText(refused('encryption_key_missing'))).toContain(
      ENCRYPTION_KEY_FIX_TEXT,
    );
    expect(sourceControlErrorText(refused('internal', 'Boom'))).toBe('Boom');
    expect(sourceControlErrorText(new ApiRequestError('Not implemented', 501))).toBe(
      MISSING_ROUTES_TEXT,
    );
  });
});

describe('leaving for a provider', () => {
  it('builds the address of the server’s manifest form page', () => {
    expect(GITHUB_APP_MANIFEST_FORM_PATH).toBe('/api/source-control/github/manifest/form');
    expect(gitHubManifestFormUrl('Q2hhbmdlIG1lOiAzMiByYW5kb20gYnl0ZXMgaGVyZSE')).toBe(
      '/api/source-control/github/manifest/form?state=Q2hhbmdlIG1lOiAzMiByYW5kb20gYnl0ZXMgaGVyZSE',
    );
    expect(gitHubManifestFormUrl('a&b=c')).toBe(
      '/api/source-control/github/manifest/form?state=a%26b%3Dc',
    );
  });

  it('sends the browser to a page with assign', () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ assign } as unknown as Location);
    browserNavigation.assign('https://gitlab.com/oauth/authorize?client_id=x');
    expect(assign).toHaveBeenCalledWith('https://gitlab.com/oauth/authorize?client_id=x');
  });
});
