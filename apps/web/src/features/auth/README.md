# Authentication

`login-route.tsx` validates the return URL and renders the login page outside
the signed-in shell. `require-login.ts` checks the current account before
entering the shell. The router's query and mutation caches also handle
expired logins. `AccountFooter` shows the account and provides the logout button.

## First-run setup

The login route's `beforeLoad` (`redirectToSetupWhenNeeded` in
`setup-route.tsx`) asks `GET /api/setup` (never cached, not retried, sent even
offline so it cannot pause) and opens `/setup` instead while the server has no
account; every way to the login page (the login guard, the 401 handler,
logout) passes there. When the answer cannot be read, the login page opens as
before. `/setup` sends to the login page once an account exists. `SetupPage`
takes the one-time token from the server logs, the email, the password and its
confirmation, checks length (8) and confirmation before sending, and shows the
server's message for a wrong or expired token, a refused password or
throttling (with a link to the login page on 409). On success the server has
already logged the new admin in (it sets the session cookie, as login does):
the page stores the user and opens the home page, without a second login. The
setup DTOs live in `api.ts`, not in `@app/protocol`.

## Single sign-on

The login page asks `GET /api/auth/sso` (public, never cached, not retried,
sent even offline) for the server's identity providers and shows one "Sign
in with <name>" button each, above an "or" and the password form; without
any (or when the answer cannot be read: a server from before single
sign-on) the password form is alone, as before. A button posts
`POST /api/auth/sso/:slug/start` with the page's `redirect`, then sends the
browser to the provider's `authorizationUrl` (`browserNavigation`, which
tests replace); while it leaves, the buttons wait ("Opening <name>…"), and
Back resets them (`useBackForwardReset`). The provider sends the browser
back to the server, which sets the session cookie and opens `redirect`, or
comes back to `/login?sso_error=<code>`: `validateLoginSearch` reads the
code leniently (`internal` for one it does not know) and the page shows its
sentence (`sso-errors.ts`) above the buttons, as an alert, until it is
dismissed or the user logs in another way. A password login refused because
the account must use a provider (403 `sso_required`) shows the server's
message like any other refusal.

## Registration and fixtures

`register.ts` contributes the login and setup routes and the account footer.
The mock routes (including `/api/setup`, driven by the `setupNeeded` mock
option), the account sample and the setup token live in
`test/fixtures/v2/auth/`. The identity providers' routes are in
`test/fixtures/v2/sso/` (`ssoLoginProviders`).
