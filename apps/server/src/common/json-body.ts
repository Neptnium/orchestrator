import {
  MAX_ALLOWED_HOST_RULE_LENGTH,
  MAX_ALLOWED_HOST_RULES,
  MAX_EGRESS_RULE_LENGTH,
  MAX_PROJECT_EGRESS_HOSTS,
  MAX_PROJECT_MCP_CONFIG_LENGTH,
  NETWORK_SETTINGS_PATH,
  SAML_PROVIDERS_PATH,
} from '@app/protocol';
import { SCIM_MEDIA_TYPE, SCIM_SCHEMA } from '../scim/scim-protocol.js';
import { STATUS_CODES } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';

/**
 * Largest JSON body for project settings and environment writes.
 * The limit covers an environment import or both full script lists, with
 * up to six JSON bytes per UTF-16 code unit plus the enclosing fields.
 */
export const PROJECT_JSON_LIMIT = '2mb';

/** Paths whose bodies may carry project environment values. */
const ENVIRONMENT_PATH = /^\/api\/projects\/[^/]+\/environment(?:\/[^/]+)?\/?$/i;

/** Path of the project PATCH that can replace both script lists. */
const PROJECT_PATH = /^\/api\/projects\/[^/]+\/?$/i;

/** The organization editor accepts 64 KiB of Markdown after decoding JSON. */
const AGENT_INSTRUCTIONS_PATH = /^\/api\/organizations\/[^/]+\/agent-instructions\/?$/i;

/** Context document writes accept a 50 KiB body after decoding JSON. */
const CONTEXT_WRITE_PATH = /^\/api\/organizations\/[^/]+\/context(?:\/[^/]+)?\/?$/i;

/** Bytes a JSON client may spend on one UTF-16 code unit of a string: `\uXXXX`. */
const ESCAPED_BYTES = 6;

/** Room for the field names, brackets and separators around the lists. */
const ENVELOPE_BYTES = 4096;

/**
 * Largest body of `PUT /api/settings/network`, in bytes: its most rules
 * (`MAX_ALLOWED_HOST_RULES`), each of the longest text
 * (`MAX_ALLOWED_HOST_RULE_LENGTH`) with every character escaped, its quotes
 * and comma.
 */
export const NETWORK_SETTINGS_JSON_LIMIT =
  MAX_ALLOWED_HOST_RULES * (MAX_ALLOWED_HOST_RULE_LENGTH * ESCAPED_BYTES + 3) + ENVELOPE_BYTES;

/**
 * Largest body of `PUT /api/organizations/:id/policies/network`, in bytes:
 * its MCP declarations (`MAX_PROJECT_MCP_CONFIG_LENGTH` characters of JSON)
 * and the pattern list a page of the previous version may still send
 * (`MAX_PROJECT_EGRESS_HOSTS` rules of `MAX_EGRESS_RULE_LENGTH`), every
 * character escaped.
 */
export const NETWORK_POLICY_JSON_LIMIT =
  MAX_PROJECT_EGRESS_HOSTS * (MAX_EGRESS_RULE_LENGTH * ESCAPED_BYTES + 3) +
  MAX_PROJECT_MCP_CONFIG_LENGTH * ESCAPED_BYTES +
  ENVELOPE_BYTES;

/** Path of the policy's network rules (Settings › Network, "Project rules"). */
const NETWORK_POLICY_PATH = /^\/api\/organizations\/[^/]+\/policies\/network\/?$/i;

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
 * status and is never logged. Environment routes and project PATCH use
 * {@link PROJECT_JSON_LIMIT}. The agent instructions editor allows for JSON
 * escaping of its Markdown, up to six bytes per byte of decoded ASCII.
 *
 * @returns Middleware parsing JSON bodies.
 */
export function jsonBodyParser(): (
  request: Request,
  response: Response,
  next: NextFunction,
) => void {
  const parse = express.json();
  const parseLarge = express.json({ limit: PROJECT_JSON_LIMIT });
  const parseMetadata = express.json({ limit: '1mb' });
  const parseAgentInstructions = express.json({ limit: '400kb' });
  // 50 KiB with every byte escaped (6 bytes), plus the title, tags and scope.
  const parseContext = express.json({ limit: '320kb' });
  const parseScim = express.json({ limit: '512kb', type: [SCIM_MEDIA_TYPE, 'application/json'] });
  const parseNetwork = express.json({ limit: NETWORK_SETTINGS_JSON_LIMIT });
  const parseNetworkPolicy = express.json({ limit: NETWORK_POLICY_JSON_LIMIT });
  return (request, response, next) => {
    const large =
      ENVIRONMENT_PATH.test(request.path) ||
      (request.method === 'PATCH' && PROJECT_PATH.test(request.path));
    const scim = /^\/api\/scim\/v2\//i.test(request.path);
    const metadata =
      request.path.toLowerCase() === SAML_PROVIDERS_PATH ||
      request.path.toLowerCase().startsWith(`${SAML_PROVIDERS_PATH}/`);
    const instructions = request.method === 'PUT' && AGENT_INSTRUCTIONS_PATH.test(request.path);
    const context =
      (request.method === 'POST' || request.method === 'PUT') &&
      CONTEXT_WRITE_PATH.test(request.path);
    const network =
      request.method === 'PUT' && request.path.toLowerCase() === NETWORK_SETTINGS_PATH;
    const networkPolicy = request.method === 'PUT' && NETWORK_POLICY_PATH.test(request.path);
    const parser = scim
      ? parseScim
      : metadata
        ? parseMetadata
        : large
          ? parseLarge
          : instructions
            ? parseAgentInstructions
            : context
              ? parseContext
              : network
                ? parseNetwork
                : networkPolicy
                  ? parseNetworkPolicy
                  : parse;
    parser(request, response, (error?: unknown) => {
      if (error === undefined || error === null) {
        next();
        return;
      }
      const reported = (error as { status?: unknown }).status;
      const statusCode =
        typeof reported === 'number' && reported >= 400 && reported < 500 ? reported : 400;
      if (scim) {
        response
          .status(statusCode)
          .type(SCIM_MEDIA_TYPE)
          .json({
            schemas: [SCIM_SCHEMA.error],
            status: String(statusCode),
            detail: BODY_ERROR_MESSAGES[statusCode] ?? 'Invalid request body',
          });
        return;
      }
      response.status(statusCode).json({
        statusCode,
        error: STATUS_CODES[statusCode] ?? 'Bad Request',
        message: BODY_ERROR_MESSAGES[statusCode] ?? 'Invalid request body',
      });
    });
  };
}
