# HTTP API and outgoing webhooks

## Authentication

The web app uses a login cookie. Scripts can send a personal access token in
the HTTP `Authorization` header. The API checks the token's scope for the
matched route, then applies the same ownership and administrator checks it
applies to a signed-in user.

```sh
curl -H "Authorization: Bearer ${ORCH_API_TOKEN}" \
  https://your-instance.example/api/projects
```

Open **User settings → Tokens** to create a token with a name, one or more
scopes, and an expiry. Copy the value from the creation screen once and store it
as a credential. The server stores its SHA-256 hash. The list shows expiry and
last authenticated use. Revocation and expiry also end open SSE connections at
their next authentication check.

Cookie-authenticated users can also manage their own tokens through the API.

| Method and path               | Description                                                                                                                                                                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/auth/tokens`        | List token metadata, including `lastUsedAt` and `expiresAt`.                                                                                                                                                                       |
| `POST /api/auth/tokens`       | Send `name` and `scopes` with exactly one expiry field. Use an ISO 8601 `expiresAt` within the next 365 days, or send `expiresInDays` as a whole number from 1 to 365 to use the server clock. The response includes `token` once. |
| `DELETE /api/auth/tokens/:id` | Revoke that token and remove it from the list.                                                                                                                                                                                     |

An invalid, expired or revoked Bearer token receives 401. A valid token with
insufficient scope receives 403. An inaccessible project or session receives
the same response as a cookie-authenticated request from that account.
Postgres shares a quota of 120 requests per token per 60 seconds. Invalid
credentials are limited to 30 attempts per direct peer address or IPv6 /64 per
60 seconds. A quota failure returns 429 with `Retry-After: 60`. Send JSON
mutations with `Content-Type: application/json`.

Token and agent-account credential management, push subscriptions, and browser redirects use the web
login. The live browser WebSocket uses the login cookie. The runner WebSocket
and runner HTTP routes use a separate sandbox credential. Provider webhooks,
health checks, and metrics use their own authentication policies.

## Route overview

`ROUTE_ACCESS` in [the authorization model](../packages/protocol/src/organizations.ts)
defines the route actions. The
[personal access token schema](../packages/protocol/src/public-api.ts) applies
those actions as Bearer scopes and maps operations on the caller's own account
to `account.*` scopes. Each request needs the route's named scope, including
operations that have separate read and write scopes for the same resource.

| Route family                                                                           | Scopes used                                                                                                                                                                |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/auth/me`, `/api/drivers`, `/api/usage`, notification reads and stream            | `account.read`                                                                                                                                                             |
| Notification read and delete actions, attachments, automation preview                  | `account.notifications.manage`, `account.attachments.manage`, `account.automations.preview`                                                                                |
| `/api/projects`, project detail, board, stream, cues, orchestrator home                | `project.read`, `project.create`, `project.settings.edit`, `session.create`                                                                                                |
| Project environment, outgoing webhooks, and automations                                | `project.environment.read`, `project.environment.manage`, `project.settings.edit`, `project.webhooks.read`, `project.read`, `project.automations.manage`, `session.create` |
| `/api/sessions`, sandbox detail, timelines, event outputs, streams and activity        | `session.read`, `session.create`, `session.manage`                                                                                                                         |
| Session prompts, cancel, configuration, tools, permission answers and browser commands | `session.prompt`, `session.approve_permission`, `session.browser.control`                                                                                                  |
| Session workspace, reviews, pull requests, and artifacts                               | `session.workspace.read`, `session.read`, `session.manage`, `session.prompt`, `session.artifacts.download`                                                                 |
| `/api/source-control` connection settings                                              | `source_control.read`, `source_control.manage` with instance administrator access                                                                                          |

See [the wire protocol](protocol.md) for request and response details.

## Organization scope

Every account belongs to the deployment organization. `GET /api/auth/me`,
with a cookie or an `account.read` token, returns its id and the caller's
role in `currentOrganization`. The cookie-authenticated discovery route
`GET /api/organizations` returns a list containing that organization.

Organization-scoped routes keep their `/api/organizations/:id/…` paths.
The `organizationId` filter on project and session lists is optional.
When supplied, it identifies the deployment organization. Personal access
tokens resolve the same organization and role as the account that created
them. The existing token scopes continue to apply.

Administrators can use **Organization** settings to edit the display
name, manage roles and send invitations. The API has no organization
creation, deletion or switch operation. See the [organization
contract](protocol.md#organization-and-members) for the retained routes.

## Project visibility

Projects are public within their organization by default. Private projects
are accessible to selected organization members and to organization owners
and admins. Tokens use their account's current project access. Hidden
projects and their children return 404 and are omitted from collections.

| Method and path                  | Token scope             | Request and response                                                                                                                         |
| -------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/projects`             | `project.create`        | Accepts optional `visibility` of `public` or `private`. Returns the project.                                                                 |
| `GET /api/projects/:id/access`   | `project.read`          | Returns visibility, selected memberships, the creator ID and the caller's management permission.                                             |
| `PATCH /api/projects/:id/access` | `project.access.manage` | Accepts `visibility` and/or `memberIds`, a replacement list of selected organization member UUIDs. Returns the updated access configuration. |

Organization owners, admins and the project's creator can update access.
The creator's grant is retained while they remain in the organization. For
example, send `{"visibility":"private","memberIds":[]}` to limit access to
the creator and organization owners and admins.

## Configure an outgoing webhook

In **Project settings → Webhooks**, enter an HTTP(S) URL, a shared signing
secret of at least 32 characters, and the events to receive. Use HTTPS for
receivers reached over untrusted networks. Set `ORCH_ENVIRONMENT_KEY` to
enable encrypted storage of webhook URLs and secrets. Existing installations
can rotate that key with `ORCH_ENVIRONMENT_PREVIOUS_KEYS`.

The application resolves the hostname before each attempt and pins the
connection to a checked address. Loopback, private, link-local, and other
special-use addresses are blocked by default. An instance administrator
can enable private destinations per webhook. Approve a replacement URL
explicitly if it also needs private access. Redirects fail delivery.

The API routes below all require project ownership and, when called with a
personal access token, the `project.webhooks.read` scope for GET requests or
`project.settings.edit` for mutations. They are relative to `/api/projects/:id/webhooks`.

| Method and path           | Description                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                   | List configured hooks with their origins, selected events, and private-address policy. Also reports whether encryption is available.      |
| `POST /`                  | Create using `url`, `secret`, `events`, and optional `allowPrivate`.                                                                      |
| `PATCH /:hookId`          | Change supplied fields. Omit the URL or secret to keep its current value. Pending attempts use the current configuration when they start. |
| `DELETE /:hookId`         | Delete the hook, pending deliveries, and its log. An HTTP attempt already in flight may finish.                                           |
| `POST /:hookId/test`      | Queue a `webhook.test` message and return 202 with `deliveryId`.                                                                          |
| `GET /:hookId/deliveries` | List up to 100 recent attempts with status, timing, fixed failure reason, and scheduled retry.                                            |

The full URL and secret are write-only. Delivery logs exclude request and
response bodies, signature headers, and network error strings. Finished
deliveries are retained for 30 days.

## Payloads and delivery

Every request is an HTTP POST with a UTF-8 JSON body. A typical payload:

```json
{
  "id": "1fa6eae9-9db6-49bb-b59e-3c11bbd9fbdd",
  "event": "ci.failed",
  "projectId": "6973c89d-865e-4ab9-a958-3c5a6bf6addc",
  "occurredAt": "2026-07-12T10:00:00.000Z",
  "sessionId": "a9f55787-af0d-448d-b146-10843914dcf9",
  "pullRequestNumber": 42,
  "headSha": "0123456789abcdef0123456789abcdef01234567"
}
```

| Event                                        | Producer and additional fields                                                                                                      |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `session.started`                            | Session creation was recorded. Includes `sessionId`.                                                                                |
| `session.finished`                           | Session was stopped. Includes `sessionId`.                                                                                          |
| `session.failed`                             | Session failed or crashed. Includes `sessionId`.                                                                                    |
| `permission.requested`                       | A permission request was recorded. Includes `sessionId` and `requestId`.                                                            |
| `pull_request.opened`, `pull_request.merged` | A PR was linked to the session or observed as merged. Includes `sessionId`, `pullRequestNumber`, and `headSha` (which can be null). |
| `ci.failed`, `ci.passed`                     | Aggregate checks changed to failing or passing, or a new head has that status. Includes the same fields as PR events.               |
| `webhook.test`                               | A user requested a test delivery. Uses the common fields only.                                                                      |

Deliveries are at least once within the retry policy, and can arrive out of
order. A 2xx response completes delivery. Network errors, timeouts, HTTP 408,
425, 429, and 5xx are retried after 10 seconds, 1 minute, 5 minutes, 30 minutes,
and 2 hours, for up to six attempts. Each attempt signs with a fresh timestamp
and the same delivery ID. Return 2xx for duplicate deliveries you have already
processed.

## Verify the signature

Each request includes these headers:

- `X-Orch-Webhook-Timestamp` is the Unix timestamp in seconds.
- `X-Orch-Webhook-Signature` is `sha256=<hex>`, computed as HMAC-SHA256 with
  the signing secret as the key. The input is the timestamp text followed by
  one dot and the exact raw body bytes.
- `X-Orch-Webhook-Delivery` is the delivery ID, also present in the signed body.

Verify the raw body before JSON parsing and use constant-time digest comparison.
Allow five minutes of clock skew in either direction. Deduplicate using the
signed `id`; check and store it durably in the same transaction as the action
you take, and keep it through the retry horizon.

Node.js:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyWebhook(rawBody, timestamp, signature, secret) {
  if (typeof timestamp !== 'string' || typeof signature !== 'string') return false;
  if (!/^\d{10}$/.test(timestamp) || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  const expected = createHmac('sha256', secret)
    .update(timestamp + '.')
    .update(rawBody)
    .digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}
```

Python:

```python
import hashlib
import hmac
import re
import time

def verify_webhook(raw_body, timestamp, signature, secret):
    if not isinstance(timestamp, str) or not isinstance(signature, str):
        return False
    if not re.fullmatch(r"[0-9]{10}", timestamp):
        return False
    if not re.fullmatch(r"sha256=[0-9a-f]{64}", signature):
        return False
    if abs(int(time.time()) - int(timestamp)) > 300:
        return False
    signed = timestamp.encode("ascii") + b"." + raw_body
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
    return hmac.compare_digest("sha256=" + expected, signature)
```
