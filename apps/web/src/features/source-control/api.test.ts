// @vitest-environment jsdom
import {
  SOURCE_CONTROL_ERROR_CODES,
  SOURCE_CONTROL_ERROR_HTTP_STATUS,
  type SourceControlErrorCode,
} from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../lib/http';
import {
  ADMIN_REQUIRED_TEXT,
  browserNavigation,
  isAdminRequired,
  isMissingRoute,
  MISSING_ROUTES_TEXT,
  sourceControlErrorCode,
  sourceControlErrorText,
} from './api';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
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
    expect(sourceControlErrorText(refused('internal', 'Boom'))).toBe('Boom');
    expect(sourceControlErrorText(new ApiRequestError('Not implemented', 501))).toBe(
      MISSING_ROUTES_TEXT,
    );
  });
});

describe('browserNavigation.postForm', () => {
  const action = 'https://github.com/organizations/cctf-team/settings/apps/new?state=abc';
  const manifest = JSON.stringify({ name: 'cctf-ci', url: 'https://app.example.com' });

  it('posts a hidden form with the fields, as a top-level navigation', () => {
    const submitted: HTMLFormElement[] = [];
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
      this: HTMLFormElement,
    ) {
      submitted.push(this);
    });
    const onBlocked = vi.fn();
    const cleanup = browserNavigation.postForm(action, { manifest }, onBlocked);

    expect(submitted).toHaveLength(1);
    const form = submitted[0];
    if (form === undefined) throw new Error('Not submitted');
    expect(form.isConnected).toBe(true);
    expect(form.method).toBe('post');
    expect(form.action).toBe(action);
    expect(form.target).toBe('');
    expect(form.hidden).toBe(true);
    const fields = Array.from(form.querySelectorAll('input'));
    expect(fields.map((input) => [input.type, input.name, input.value])).toEqual([
      ['hidden', 'manifest', manifest],
    ]);

    cleanup();
    expect(form.isConnected).toBe(false);
    expect(onBlocked).not.toHaveBeenCalled();
  });

  it('reports a form-action CSP violation once, and ignores other directives', () => {
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
    const onBlocked = vi.fn();
    browserNavigation.postForm(action, { manifest }, onBlocked);
    const violation = (directive: string): Event =>
      Object.assign(new Event('securitypolicyviolation'), { effectiveDirective: directive });

    document.dispatchEvent(violation('img-src'));
    expect(onBlocked).not.toHaveBeenCalled();
    expect(document.querySelector('form')).not.toBeNull();

    document.dispatchEvent(violation('form-action'));
    document.dispatchEvent(violation('form-action'));
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(document.querySelector('form')).toBeNull();
  });

  it('sends the browser to a page with assign', () => {
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ assign } as unknown as Location);
    browserNavigation.assign('https://gitlab.com/oauth/authorize?client_id=x');
    expect(assign).toHaveBeenCalledWith('https://gitlab.com/oauth/authorize?client_id=x');
  });
});
