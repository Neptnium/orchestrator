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

## Registration and fixtures

`register.ts` contributes the login and setup routes and the account footer.
The mock routes (including `/api/setup`, driven by the `setupNeeded` mock
option), the account sample and the setup token live in
`test/fixtures/v2/auth/`.
