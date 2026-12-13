import type { ApiError } from '@app/protocol';

/** Errors that occur before the server responds or while processing its response. */
export class ApiClientError extends Error {
  override readonly name = 'ApiClientError';

  constructor(
    readonly kind: 'input' | 'network' | 'response',
    message: string,
  ) {
    super(message);
  }
}

/** A non-success HTTP response, with the public error body when available. */
export class ApiHttpError extends Error {
  override readonly name = 'ApiHttpError';

  constructor(
    readonly status: number,
    readonly body: ApiError | undefined,
    readonly retryAfter: string | null,
  ) {
    super(body?.message ?? `HTTP ${status.toString()}`);
  }
}
