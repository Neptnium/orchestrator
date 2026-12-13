# Single sign-on

The instance settings page "Single sign-on" (`/settings/sso`,
`SSO_SETTINGS_PAGE_PATH`; docs/protocol.md "Single sign-on", setup in
docs/sso.md): the OpenID Connect identity providers of the server, for
admins. There is no mockup; it uses the instance settings' frame
(`InstanceSettingsLayout` in `instance-settings/`, shared with "Source
control" and "Audit log"), with the settings navigation (`SettingsNav`:
"Agent accounts", then "Source control", "Audit log" and "Single sign-on"
for admins; a row of tabs on phones).

## Providers

Each card: a monogram of the display name (no other product's logo), the
name and the issuer, Edit and Remove, then the callback URL (with a copy
button: the redirect URI to register at the provider), the client ID, which
new accounts it creates (its allowed domains, or none), whether password
login stays on for its accounts, and how many accounts are linked to it.
Removing asks first: the button leaves the login page and the links go, the
accounts stay.

## Adding and editing

`SsoProviderForm`: display name, slug (suggested from the name until the
admin edits it; fixed once saved, it names the callback URL, shown as it is
typed), issuer URL, client ID, client secret, allowed email domains
(commas, spaces or new lines; `@` and duplicates dropped) and the password
login switch. The draft is checked with the server's rules before it is
sent (`format.ts`). The server reads the issuer's discovery document before
it stores anything, so a wrong issuer comes back as `discovery_failed` with
the reason.

An edit shows the slug, issuer and client ID without letting them change
(the server refuses it too: account links only mean something for one issuer
and client); an empty secret keeps the stored one.

The client secret is write-only: sent with a plain request (not as mutation
variables, which the query client keeps), cleared as soon as it is sent,
and never put in the URL, storage or a log. A plain request's 401 is handed
to the app's login recovery (`useLoginRecovery`). Without an encryption key
(`SsoOptions.encryptionAvailable` false) adding is off, with a warning.

Tests use the mock routes of `test/fixtures/v2/sso/` (scenarios:
`ssoProviders`, `ssoState`, `ssoEncryption`; changes during a scenario are
kept in `ssoAdded`, `ssoChanged` and `ssoRemoved`; the login page's
providers come from `ssoLoginProviders`).
