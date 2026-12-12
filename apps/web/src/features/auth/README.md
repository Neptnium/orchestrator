# Authentication

`login-route.tsx` validates the return URL and renders the login page outside
the signed-in shell. `require-login.ts` checks the current account before
entering the shell. The router's query and mutation caches also handle
expired logins. `AccountFooter` shows the account and provides the logout button.

`setup-route.tsx` and `SetupPage` are the first-run setup: the login route's
`beforeLoad` opens `/setup` instead while `GET /api/setup` says no account
exists (see apps/web/README.md, "Login and first-run setup").

`register.ts` contributes the login and setup routes and the account footer.
The mock routes (including `/api/setup`, driven by the `setupNeeded` mock
option), the account sample and the setup token live in
`test/fixtures/v2/auth/`.
