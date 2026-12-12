# Authentication

`login-route.tsx` validates the return URL and renders the login page outside
the signed-in shell. `require-login.ts` checks the current account before
entering the shell. The router's query and mutation caches also handle
expired logins. `AccountFooter` shows the account and provides the logout button.

`register.ts` contributes the login route and the account footer. The mock
routes and account sample live in `test/fixtures/v2/auth/`.
