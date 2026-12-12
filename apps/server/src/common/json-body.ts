import { STATUS_CODES } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';

/**
 * Largest JSON body of the environment routes: an import may hold 256 Ki
 * characters of names and values (`MAX_ENV_TOTAL_LENGTH`), up to six bytes
 * each once escaped in JSON.
 */
export const ENVIRONMENT_JSON_LIMIT = '2mb';

/** Paths whose bodies may carry project environment values. */
const ENVIRONMENT_PATH = /^\/api\/projects\/[^/]+\/environment(?:\/[^/]+)?\/?$/i;

/** Message answered for each status of a refused body; never the body's text. */
const BODY_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  400: 'Malformed JSON body',
  413: 'Request body too large',
  415: 'Unsupported request body encoding',
};

/**
 * Builds the JSON body parser of the API.
 *
 * @remarks
 * Express's parser reports a malformed body with the `JSON.parse` message,
 * which quotes part of the body, and Express's default handler logs it and
 * may send it back. A body can hold a secret (a password, an environment
 * value), so a refused body is answered here with a fixed message per
 * status and is never logged. The environment routes accept larger bodies
 * ({@link ENVIRONMENT_JSON_LIMIT}); every other route keeps Express's
 * default limit.
 *
 * @returns Middleware parsing JSON bodies.
 */
export function jsonBodyParser(): (
  request: Request,
  response: Response,
  next: NextFunction,
) => void {
  const parse = express.json();
  const parseLarge = express.json({ limit: ENVIRONMENT_JSON_LIMIT });
  return (request, response, next) => {
    const parser = ENVIRONMENT_PATH.test(request.path) ? parseLarge : parse;
    parser(request, response, (error?: unknown) => {
      if (error === undefined || error === null) {
        next();
        return;
      }
      const reported = (error as { status?: unknown }).status;
      const statusCode =
        typeof reported === 'number' && reported >= 400 && reported < 500 ? reported : 400;
      response.status(statusCode).json({
        statusCode,
        error: STATUS_CODES[statusCode] ?? 'Bad Request',
        message: BODY_ERROR_MESSAGES[statusCode] ?? 'Invalid request body',
      });
    });
  };
}
