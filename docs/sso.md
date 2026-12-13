# Single sign-on and directory provisioning

## OpenID Connect

People can sign in with an identity provider instead of a password: Google,
Microsoft Entra ID, Okta, Keycloak, or any provider that speaks OpenID
Connect. An admin adds providers in the app (sidebar footer, "Instance
settings", "Single sign-on"); the login page then shows a "Sign in with
<name>" button for each, above the password form.

Protocol details (routes, schemas, error codes): [protocol.md](protocol.md),
"Single sign-on". Security model: [ARCHITECTURE.md](../ARCHITECTURE.md),
"Security model", "Single sign-on".

## Before you start

- **An encryption key.** The server seals each provider's client secret with
  `ORCH_ENVIRONMENT_KEY` (the key of project environment values, see
  `apps/server/README.md`). Without it the page shows a warning and adding a
  provider is off.
- **The address people use.** The callback URL the provider sends browsers
  back to is built from `ORCH_PUBLIC_ORIGIN`, or from the request's own
  address when it is unset. Behind a reverse proxy, set `ORCH_PUBLIC_ORIGIN`
  (for example `https://orch.example.com`), so the callback URL is the
  public one. The settings page shows the origin it uses.
- **HTTPS.** Identity providers require an `https://` callback URL (only
  `http://localhost` is accepted by most for development). Set
  `ORCH_COOKIE_SECURE=true` once the app is served over HTTPS.
- The server must reach the provider (discovery document, token endpoint,
  keys) and so must the browsers, **at the same issuer URL**.

## Adding a provider

Each provider has:

| Field                 | What it is                                                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Display name          | The login page shows "Sign in with" and this name.                                                                                                                                                       |
| Slug                  | Lower-case letters, digits and hyphens. It names the provider's callback URL, `<origin>/api/auth/sso/<slug>/callback`, shown as you type: register that URL at the provider. Fixed once saved.           |
| Issuer URL            | The provider's issuer. The server reads `<issuer>/.well-known/openid-configuration` when you save, and refuses a provider whose document it cannot read or use (the message says why). Fixed once saved. |
| Client ID             | The client (application) ID the provider gave you. Fixed once saved.                                                                                                                                     |
| Client secret         | Write-only: stored encrypted, never shown again. Leave it empty in an edit to keep it; enter a new one when you rotate it at the provider.                                                               |
| Allowed email domains | Who gets an account at their first sign-in (see "Accounts"). Empty: nobody new, only people whose account already exists.                                                                                |
| Password login        | On by default. Off: accounts linked to this provider, and accounts whose email domain is one of its allowed domains, can no longer log in with a password. The admin account always can (see below).     |

The slug, issuer and client ID cannot change because account links are kept
per provider and subject, and a subject only means something for one issuer
(and, at some providers such as Entra ID, one client). To change them, remove
the provider and add it again: existing accounts link again by email at their
next sign-in.

Removing a provider removes its button and its account links. The accounts
stay: those with a password can still use it; those created by a sign-in have
no password and cannot log in until a provider links them again. Sessions the
provider already opened last until they expire or the user logs out.

## Accounts

A sign-in ends on an account, found in this order:

1. **The account linked to this identity** (the provider and the ID token's
   `sub`). A changed email at the provider does not break the link.
2. **The account with the same email** (the provider must vouch for the
   address: `email_verified`). It is linked now, so later sign-ins take step
   1. An account can be linked to one identity per provider: another identity
      with the same email is refused (`identity_conflict`).
3. **A new account**, when the email's domain is one of the provider's
   allowed domains (exactly that domain, not its subdomains). It has no
   password.
4. Otherwise the sign-in is refused (`domain_not_allowed`): "No account exists
   for your email address, and this provider cannot create one for its
   domain."

Steps 2 and 3 trust the provider's word about the address, so they need a
provider that is **authoritative** for it. Organization directories (Entra ID
with `xms_edov`, Okta, Keycloak) are, for every address they mark verified.
Google is only for Gmail addresses and for Google Workspace accounts (their
ID token carries `hd`): a consumer Google account with a third-party address
was verified once, when the address was added, and that mailbox may belong
to someone else today. With Google, such an address neither links an account
nor creates one (`email_not_authoritative`); an identity linked before keeps
signing in (step 1 does not depend on the address).

The first account (created by the first-run setup or `ORCH_ADMIN_EMAIL`) stays
the admin, also when it signs in with a provider.

Organizations (task E1) hook in at step 3: a new account goes through
`SsoUserProvisioning.userCreated` (`apps/server/src/sso/sso-user-provisioning.ts`)
in the transaction that creates it. The implementation in `app.module.ts`
adds the new user to the default organization.

### Password login

A provider with password login off refuses a password login, once the
password is verified (a wrong password still reads "Invalid email or
password"), with "Password login is off for this account: sign in with
<name>." It applies to accounts linked to that provider and to accounts whose
email domain is one of its allowed domains. **The admin account is never
refused**: it is the way back in when a provider is down or misconfigured.
Accounts created by a sign-in have no password anyway; the switch matters for
accounts that had one before.

Sessions work as with a password: the same HTTP-only cookie, the same
lifetime (`ORCH_SESSION_TTL_HOURS`), and logout ends the app's session only
(not the provider's).

## Provider setup

Every provider needs the same three things from you: the **callback URL**
shown in the form (as the redirect URI), the **issuer URL**, and the **client
ID and secret** it gives back. The server asks for the scopes `openid email
profile`, uses the authorization code flow with PKCE (`S256`), and
authenticates with the client secret (`client_secret_basic`, or
`client_secret_post` when the provider only offers that).

### Google

1. In the Google Cloud console, open **Google Auth Platform** (formerly "APIs
   & Services", "OAuth consent screen") and configure the app: its name, and
   its **audience**: _Internal_ (only your Google Workspace organization) or
   _External_.
2. **Clients**, **Create client**: application type _Web application_. Under
   **Authorized redirect URIs**, add the callback URL.
3. Copy the client ID and the client secret.
4. In the app: issuer URL `https://accounts.google.com`, the client ID and
   secret, and your Workspace domain (for example `example.com`) as allowed
   domain.

Google sends `email` and `email_verified` in the ID token, and `hd` for a
Google Workspace account. The server recognizes Google's issuer and applies
Google's rules ("Accounts" above): only Gmail addresses and Workspace
accounts link or create an account. With an _External_ audience anyone with a
Google account can reach the sign-in; the allowed domains still decide who
gets a new account. Allow your Workspace domain, not a domain whose mail is
hosted elsewhere: its people's Google accounts would be consumer accounts
with a third-party address, which Google does not vouch for.

### Microsoft Entra ID

1. In the Microsoft Entra admin center: **Applications**, **App
   registrations**, **New registration**. Supported account types:
   _Accounts in this organizational directory only_ (single tenant).
   Redirect URI: platform _Web_, the callback URL.
2. **Certificates & secrets**, **New client secret**: copy its **Value** (not
   its Secret ID). Entra secrets expire: note the date, and enter the new one
   in the app before it does.
3. **Token configuration**, **Add optional claim**, token type _ID_: add
   **`email`** and **`xms_edov`** (accept adding the Microsoft Graph `email`
   permission when asked). Entra does not issue `email_verified`; `xms_edov`
   ("email domain owner verified") tells the server the address is one the
   tenant vouches for, and the server accepts it in place of
   `email_verified`. Without it every sign-in is refused with
   `email_unverified`.
4. **API permissions**: Microsoft Graph delegated `openid`, `email` and
   `profile` (grant admin consent if your tenant requires it).
5. In the app: issuer URL `https://login.microsoftonline.com/<tenant ID>/v2.0`
   with your **tenant ID** (the Directory (tenant) ID of the overview page),
   the **Application (client) ID** and the secret's value.

The multi-tenant endpoints (`common`, `organizations`) are not supported:
their discovery document announces a templated issuer that matches no token.
Users without an email address (the `mail` attribute) cannot sign in
(`email_missing`).

### Okta

1. In the Okta Admin Console: **Applications**, **Applications**, **Create
   App Integration**. Sign-in method _OIDC - OpenID Connect_, application
   type _Web Application_.
2. Grant type _Authorization Code_. **Sign-in redirect URIs**: the callback
   URL. **Assignments**: the people or groups who may sign in.
3. On the **General** tab: client authentication _Client secret_ (and
   _Require PKCE as additional verification_ may be on). Copy the client ID
   and secret.
4. In the app: issuer URL `https://<your-org>.okta.com` (the org
   authorization server) or, with a custom authorization server,
   `https://<your-org>.okta.com/oauth2/default` (its **Issuer URI** under
   **Security**, **API**).

When the ID token leaves the email claims out, the server reads them from
the userinfo endpoint.

### Keycloak

1. In the realm: **Clients**, **Create client**. Client type _OpenID
   Connect_, a client ID.
2. **Capability config**: _Client authentication_ on (a confidential client),
   _Standard flow_ on; the other flows can stay off.
3. **Login settings**: **Valid redirect URIs**: the callback URL.
4. **Credentials** tab: copy the client secret. Optionally, under
   **Advanced**, set _Proof Key for Code Exchange Code Challenge Method_ to
   `S256`.
5. In the app: issuer URL `https://<host>/realms/<realm>` (older versions:
   `https://<host>/auth/realms/<realm>`).

Keycloak sends `email_verified` from the user's _Email verified_ flag: turn
on _Verify email_ in the realm's login settings, or set the flag on users
you trust, or their sign-ins are refused with `email_unverified`. The issuer
must be the same URL for the browsers and for the server: in Docker, set
Keycloak's hostname (`KC_HOSTNAME`) to the public address rather than letting
the server reach it by its service name. `http://` issuers are refused except
on `localhost`.

## Troubleshooting

A refused sign-in sends the browser back to the login page with a sentence
and `?sso_error=<code>`. The server's log has the detail (a warning
`sso sign-in refused`, with the provider's slug, the code and why), never a
token or a secret.

| Code                      | What happened                                                                               | What to check                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `domain_not_allowed`      | No account has the email, and its domain is not allowed.                                    | Add the domain to the provider, or create the account first.                                                        |
| `email_unverified`        | The provider does not vouch for the email.                                                  | Google, Okta: the user's address. Entra ID: the `xms_edov` optional claim. Keycloak: the _Email verified_ flag.     |
| `email_not_authoritative` | Google verified the address once, but it is neither Gmail nor a Google Workspace account.   | Sign in with a Workspace or Gmail account, or log in another way.                                                   |
| `email_missing`           | No email in the ID token or from userinfo.                                                  | The `email` scope or claim at the provider; Entra ID: the `email` optional claim and the user's `mail` attribute.   |
| `token_invalid`           | The provider refused the code (wrong secret, redirect URI), or the ID token failed a check. | The log's detail: a renewed client secret, another audience, an issuer that differs, a clock off by more than 60 s. |
| `provider_unavailable`    | The provider's discovery document, token endpoint or keys did not answer.                   | That the server reaches the issuer URL (DNS, firewall, proxy).                                                      |
| `state_invalid`           | The callback does not match a sign-in started in this browser.                              | Cookies blocked, or a callback link opened in another browser.                                                      |
| `state_expired`           | More than ten minutes between the button and the callback.                                  | Try again.                                                                                                          |
| `state_used`              | The callback was already used (a reload).                                                   | Try again.                                                                                                          |
| `denied`                  | The user cancelled at the provider, or is not assigned to the application.                  | Assignments at the provider (Okta, Entra ID).                                                                       |
| `provider_error`          | The provider answered with another error.                                                   | The provider's own logs.                                                                                            |
| `identity_conflict`       | The account with that email is linked to another identity of this provider.                 | An identity deleted and recreated at the provider; see "Not covered".                                               |
| `provider_removed`        | The provider was removed while the sign-in was in progress.                                 | Choose another provider.                                                                                            |

A provider the server cannot add answers `discovery_failed` with the reason:
the issuer URL differs from the one its document announces (enter that one),
no `S256` PKCE, only symmetric (`HS256`) ID token signatures, or an endpoint
that is not `https://`.

## What the server checks

- The discovery document's issuer equals the issuer URL (up to a trailing
  slash); its endpoints are `https://` (or `http://` on a loopback host);
  it offers the code flow; it offers `S256` when it lists PKCE methods; it
  signs ID tokens with an asymmetric algorithm.
- `state`: 256 random bits, single use, ten minutes, and bound to the browser
  that started the sign-in by an HTTP-only cookie (`orch_sso`), so a callback
  link handed to someone else does not sign them in (login CSRF).
- PKCE `S256`, and the `nonce` of the sign-in in the ID token.
- The ID token's signature against the provider's published keys (fetched
  again once when no key matches, which is how key rotation reaches the
  server), its issuer, its audience (the client ID, and `azp` when there are
  several audiences), `exp` and `iat` (60 s of clock skew) and `sub`.
- When the provider announces it (RFC 9207), the callback's `iss` parameter.
- `email_verified` (or Entra ID's `xms_edov`).

## Not covered

- Logout at the provider (RP-initiated logout, front- or back-channel
  logout). Logging out ends the app's session only, and a user removed at
  the provider keeps an open session until it expires.
- Groups or roles from the provider, and SCIM provisioning.
- An admin view of the account links, and unlinking an identity
  (`identity_conflict` today needs the link row removed in Postgres:
  `delete from sso_identities where user_id = … and provider_id = …`).
- Client authentication with a private key (`private_key_jwt`) or mTLS,
  encrypted ID tokens, and the multi-tenant Entra ID endpoints.
- Signed userinfo answers (only JSON is read).

## SAML 2.0

In **Instance settings → Single sign-on → SAML 2.0**, an instance admin
can add a provider for the entire instance or for a specific organization.
Set `ORCH_PUBLIC_ORIGIN` to the public HTTPS address. The browser uses a
short-lived secure cookie on the cross-site assertion POST. Register the
same URL shown in settings as both the Assertion Consumer Service (ACS)
and SP entity ID (audience). The IdP must receive AuthnRequests over
HTTP-Redirect and send its responses over HTTP-POST.

Import an IdP metadata XML file or provide a public HTTPS metadata URL.
URL import uses a single bounded request, restricted to public IP addresses
with redirects disabled. For a private IdP, download and upload its
metadata XML. Both methods pin the signing certificates in the document.
Use **Rotate metadata** to refresh the certificates or sign-in URL for the
same issuer. Metadata is fetched when imported.

Configure the IdP to sign its assertions and include an audience,
a stable NameID, and the user’s directory email in the selected attribute.
An email-format NameID can supply the email when that attribute is absent.
The assertion needs a bearer subject confirmation with the ACS recipient,
the AuthnRequest ID and an expiry. The server verifies the issuer, audience,
recipient, time conditions and signatures. Both the browser-bound request
and the assertion ID are single-use across all server instances.
The flow supports SP-initiated login with unencrypted assertions.

The account linking order is the same as OpenID Connect. SAML trusts the
configured IdP to be authoritative for addresses in its signed assertions.
An organization provider can link existing accounts only if they already
belong to that organization, and cannot sign in the instance administrator.
New accounts in an allowed domain join the selected organization as members.
Instance-wide providers enroll new accounts in the default organization.
When SCIM should control onboarding and roles, leave the SAML allowed
domains empty, have an instance admin approve the organization's SCIM email
domains, and provision users before they sign in.

## SCIM 2.0

In **Organization settings → Provisioning**, an organization owner or
instance admin can copy the SCIM service URL and generate its bearer token.
Copy the token into the IdP before closing the page. The server stores its
digest. Rotating or revoking a token takes effect immediately.

An instance administrator sets the allowed email domains on the same
Provisioning page before the directory syncs users. The list is empty by
default. User creation or an email change requires an exact match for the
account email domain. Removing a domain blocks new claims in that domain.
Existing users can still be deactivated or deleted.

Set the IdP’s matching attribute to `userName` or `externalId`. For each user
send an email as `userName`, or supply it in `emails`. SCIM creates and
manages accounts within that directory. An existing account with the same
email causes a conflict. Directory users start as viewers, and the highest
role mapped to a group’s display name applies. Group changes recalculate
roles for affected members. SCIM groups can grant viewer, member or admin.
Ownership is managed in the app.

Setting `active` to false disables the account instance-wide. It revokes
its browser sessions and personal access tokens, removes the provisioning
organization’s membership, and queues stops for all sessions owned by the
account, including personal and other-organization sessions. The runner
gets the normal stop request, and the sandbox cleanup still runs if it
fails to detach. Shared session history and workspace volumes are retained.
Other users' sessions continue. If the account owns an organization,
transfer ownership before deprovisioning. Setting `active` to true restores
the directory membership based on current mappings. The user signs in again
and creates any personal tokens they need.

Deleting a User also removes it from the directory and its groups.
The disabled app account remains to preserve ownership and history, and its
email stays reserved. Revoking the SCIM credential pauses directory writes
until a new token is issued. It leaves existing accounts and roles in place.
Credential changes, role mappings, resource mutations and invalid credentials
are recorded in the audit log.
