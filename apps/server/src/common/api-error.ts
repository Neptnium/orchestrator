import { STATUS_CODES } from 'node:http';
import { HttpException } from '@nestjs/common';

/**
 * Builds an HTTP error whose body is the usual API error plus fields of
 * its own, such as the `code` of `CueApiError` or the `problems` of
 * `AgentSettingsApiError`.
 *
 * @remarks
 * Nest sends an object given to `HttpException` as the body, unchanged.
 * The message must never quote a secret.
 *
 * @param statusCode - HTTP status.
 * @param message - Text for the user.
 * @param extra - The other fields of the body (`code`, …).
 * @returns The exception to throw.
 */
export function apiError(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): HttpException {
  return new HttpException(
    { statusCode, error: STATUS_CODES[statusCode] ?? 'Error', message, ...extra },
    statusCode,
  );
}
