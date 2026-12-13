import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { ROUTE_ACCESS } from '@app/protocol';
import { expect } from 'vitest';
import { auditPermissionAnswer } from '../src/audit/permission-answer.js';
import { GitHubAppFlowService } from '../src/github/github-app-flow.service.js';

// Operational writes and transient handshakes do not change security configuration.
// These exact route keys are checked against the registered controllers.
const exceptions: Readonly<Record<string, string>> = {
  'PUT /api/auth/me/organization': 'Selects a view of an existing membership.',
  'POST /api/auth/sso/:slug/start':
    'Creates only an expiring OIDC flow; the callback audits sign-in.',
  'POST /api/invitations/preview': 'Reads a pending invitation; only the request quota is updated.',
  'POST /api/source-control/github/manifest':
    'Creates an expiring flow; the callback audits App creation.',
  'GET /api/source-control/github/manifest/form': 'Marks the transient manifest form as served.',
  'POST /api/source-control/gitlab/:id/authorize':
    'Creates an expiring OAuth flow; the callback audits connection authorization.',
  'POST /api/agent-accounts/logins':
    'Starts a transient sign-in; the runner result audits completion.',
  'POST /api/agent-accounts/logins/:id/code': 'Seals a one-time code for the pending sign-in.',
  'POST /api/agent-accounts/logins/:id/cancel':
    'Cancels a pending sign-in before it can grant access.',
  'POST /api/runner/agent-logins/:id/prompt': 'Updates progress of the pending sign-in.',
  'POST /api/runner/agent-logins/:id/code':
    'Consumes the already sealed code for the pending sign-in.',
  'POST /api/runner/sessions/:sessionId/git-credential':
    'Each issuance is recorded in the dedicated git_credential_issuances ledger.',
  'POST /api/runner/sessions/:sessionId/environment':
    'Reads and seals environment for the authorized runner; does not change settings.',
  'POST /api/runner/sessions/:id/artifacts': 'Stores a session output through runner admission.',
  'POST /api/webhooks/github': 'Signed provider event intake; synchronizes repo and session state.',
  'POST /api/webhooks/github/:id': 'Signed provider event intake for a registered connection.',
  'POST /api/egress/decisions': 'Evaluates network policy without changing it.',
  'POST /api/attachments': 'Stages user input for a session, subject to ownership and quotas.',
  'DELETE /api/artifacts/:id': 'Deletes an output of a session the caller can manage.',
  'POST /api/notifications/read': 'Changes the caller’s inbox read markers.',
  'DELETE /api/notifications': 'Clears the caller’s inbox.',
  'POST /api/automations/preview':
    'Calculates a schedule without creating or changing an automation.',
  'PATCH /api/sessions/:id': 'Changes session metadata or per-session workflow toggles.',
  'POST /api/sessions/:id/prompts': 'Queues work in the session command history.',
  'DELETE /api/sessions/:id/prompts/:commandId': 'Withdraws a pending session command.',
  'POST /api/sessions/:id/tasks/:taskId/stop': 'Stops a task via the session command history.',
  'POST /api/sessions/:id/cancel': 'Cancels a turn via the session command history.',
  'POST /api/sessions/:id/stop': 'Requests the ordinary sandbox lifecycle stop.',
  'DELETE /api/sessions/:id': 'Deletes a session the caller can manage.',
  'POST /api/sessions/:id/browser/commands': 'Drives the authorized live session browser.',
  'POST /api/sessions/:id/cues/:cueId/run': 'Queues work via the session command history.',
  'POST /api/sessions/:id/scripts/:commandId/stop': 'Stops work via the session command history.',
  'POST /api/sessions/:id/reviews': 'Requests a review tracked in the review history.',
  'POST /api/reviews/:id/cancel': 'Cancels a review run in the review history.',
  'POST /api/reviews/:id/deliver': 'Delivers review feedback through the session command history.',
  'PATCH /api/reviews/:id': 'Changes the workflow state of a review run.',
  'POST /api/sessions/:id/pull-request':
    'Opens or adopts a pull request in the provider and session history.',
};

const stateChangingGets = new Set([
  ...ROUTE_ACCESS.filter(({ callback }) => callback).map(({ path }) => path),
  '/api/auth/sso/:slug/callback',
  '/api/audit/events/export',
]);

const delegated = new Map([
  ['GET /api/source-control/github/callback', { call: 'this.flow.callback(', method: 'callback' }],
  ['GET /api/source-control/github/:id/setup', { call: 'this.flow.setup(', method: 'setup' }],
]);

function writesAudit(handler: unknown): boolean {
  return (
    typeof handler === 'function' && /\.audit\.(?:audited|record|recordIn)\(/.test(String(handler))
  );
}

function metadataPaths(value: string | string[]): string[] {
  return Array.isArray(value) ? value : [value];
}

/**
 * Asserts every registered mutating controller handler writes an audit event
 * or has a specific rationale for omitting one. Uses actual handler bodies
 * so removing a writer also fails, even when the route still exists.
 *
 * @param modules - The application’s live Nest module container.
 */
export function expectAuditRouteParity(modules: ModulesContainer): void {
  const routes = new Set<string>();
  const missing: string[] = [];
  for (const { controllers } of modules.values()) {
    for (const { metatype } of controllers.values()) {
      if (metatype === null) continue;
      const base = metadataPaths(Reflect.getMetadata(PATH_METADATA, metatype) as string | string[]);
      const prototype = (metatype as { prototype: Record<string, unknown> }).prototype;
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[name];
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (method === undefined) continue;
        const sub = metadataPaths(Reflect.getMetadata(PATH_METADATA, handler) as string | string[]);
        for (const prefix of base) {
          for (const path of sub) {
            const fullPath =
              '/' +
              [prefix, path]
                .map((part) => part.replace(/^\/+|\/+$/g, ''))
                .filter(Boolean)
                .join('/');
            if (method === RequestMethod.GET && !stateChangingGets.has(fullPath)) continue;
            const key = `${RequestMethod[method]} ${fullPath}`;
            routes.add(key);
            const delegate = delegated.get(key);
            const audited =
              writesAudit(handler) ||
              (/\bauditPermissionAnswer\s*\)?\s*\(/.test(String(handler)) &&
                /\baudit\.audited\(/.test(String(auditPermissionAnswer))) ||
              (delegate !== undefined &&
                String(handler).includes(delegate.call) &&
                writesAudit(
                  Object.getOwnPropertyDescriptor(GitHubAppFlowService.prototype, delegate.method)
                    ?.value,
                ));
            if (audited === Object.hasOwn(exceptions, key)) {
              missing.push(
                `${key} (${audited ? 'remove stale exception' : 'missing audit or exception'})`,
              );
            }
          }
        }
      }
    }
  }
  expect(missing.sort()).toEqual([]);
  expect(
    [
      ...Object.keys(exceptions),
      ...delegated.keys(),
      ...[...stateChangingGets].map((path) => `GET ${path}`),
    ].filter((route) => !routes.has(route)),
  ).toEqual([]);
}
