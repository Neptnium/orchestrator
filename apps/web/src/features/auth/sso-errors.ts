import type { SsoLoginErrorCode } from '@app/protocol';

/**
 * What the login page says when a sign-in with an identity provider failed
 * (`?sso_error=`, docs/protocol.md "Single sign-on"). The server never puts
 * the email address or any detail in the URL: the admin finds those in its
 * logs.
 */
export const SSO_ERROR_TEXT: Readonly<Record<SsoLoginErrorCode, string>> = {
  state_invalid:
    'The sign-in could not be completed in this browser. Start it again from this page.',
  state_expired: 'The sign-in took too long. Try again.',
  state_used: 'This sign-in was already used. Try again.',
  denied: 'The sign-in was cancelled at the identity provider.',
  provider_error: 'The identity provider refused the sign-in. Try again, or ask an admin.',
  provider_unavailable: 'The identity provider did not answer. Try again in a moment.',
  token_invalid:
    'The identity provider’s answer could not be verified. Ask an admin to check its settings.',
  email_missing:
    'The identity provider did not share your email address. Ask an admin to check its settings.',
  email_unverified:
    'Your email address is not verified at the identity provider. Verify it there, then try again.',
  email_not_authoritative:
    'Your identity provider cannot vouch for this email address (with Google: only Gmail addresses and Google Workspace accounts). Sign in with such an account, or log in another way.',
  domain_not_allowed:
    'No account exists for your email address, and this provider cannot create one for its domain. Ask an admin to create your account or to allow your domain.',
  identity_conflict:
    'The account with your email address is already linked to another identity at this provider. Ask an admin.',
  provider_removed: 'This sign-in option no longer exists. Choose another way to log in.',
  internal: 'The sign-in failed. Try again, or ask an admin.',
};
