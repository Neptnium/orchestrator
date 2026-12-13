import {
  CreateSsoProviderRequestSchema,
  MAX_SSO_ALLOWED_DOMAINS,
  normalizeSsoIssuer,
  SSO_PROVIDER_SLUG_PATTERN,
  SsoDomainSchema,
  type CreateSsoProviderRequest,
  type UpdateSsoProviderRequest,
} from '@app/protocol';

/** What the provider form holds. */
export interface SsoProviderDraft {
  displayName: string;
  slug: string;
  issuer: string;
  clientId: string;
  /** Write-only: empty in an edit keeps the stored secret. */
  clientSecret: string;
  /** Domains as typed: separated by commas, spaces or new lines. */
  domains: string;
  passwordLogin: boolean;
}

/** Why each field of a draft is refused, by field. */
export type SsoDraftProblems = Partial<Record<keyof SsoProviderDraft, string>>;

/**
 * Suggests a slug from a display name: lower-case, hyphens between words,
 * starting with a letter, at most 32 characters.
 *
 * @param displayName - The display name.
 * @returns A valid slug, or an empty string when nothing usable is left.
 */
export function suggestSlug(displayName: string): string {
  const words = displayName
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return SSO_PROVIDER_SLUG_PATTERN.test(words) ? words : '';
}

/**
 * Reads the allowed domains as typed.
 *
 * @param text - Domains separated by commas, spaces or new lines.
 * @returns The domains (normalized, unique), or the first one refused.
 */
export function parseDomains(text: string): { domains: string[] } | { invalid: string } {
  const domains: string[] = [];
  for (const part of text.split(/[\s,;]+/)) {
    if (part === '') continue;
    const parsed = SsoDomainSchema.safeParse(part.replace(/^@/, ''));
    if (!parsed.success) return { invalid: part };
    if (!domains.includes(parsed.data)) domains.push(parsed.data);
  }
  return { domains };
}

/**
 * Checks the domains of a draft.
 *
 * @param text - The domains as typed.
 * @param problems - Receives the refusal.
 * @returns The domains, or null when refused.
 */
function checkDomains(text: string, problems: SsoDraftProblems): string[] | null {
  const parsed = parseDomains(text);
  if ('invalid' in parsed) {
    problems.domains = `“${parsed.invalid}” is not a domain name: enter domains such as example.com`;
    return null;
  }
  if (parsed.domains.length > MAX_SSO_ALLOWED_DOMAINS) {
    problems.domains = `At most ${String(MAX_SSO_ALLOWED_DOMAINS)} domains`;
    return null;
  }
  return parsed.domains;
}

/**
 * Checks a new provider before it is sent, with the server's rules.
 *
 * @param draft - The form.
 * @returns The request, or the problems by field.
 */
export function checkNewProvider(
  draft: SsoProviderDraft,
):
  | { request: CreateSsoProviderRequest; problems: null }
  | { request: null; problems: SsoDraftProblems } {
  const problems: SsoDraftProblems = {};
  if (draft.displayName.trim() === '') problems.displayName = 'Enter the name the login page shows';
  if (!SSO_PROVIDER_SLUG_PATTERN.test(draft.slug)) {
    problems.slug = 'Use lower-case letters, digits and hyphens, starting with a letter';
  }
  if (normalizeSsoIssuer(draft.issuer) === null) {
    problems.issuer = 'Enter the issuer URL: https://, without a query (http:// only on localhost)';
  }
  if (draft.clientId.trim() === '') problems.clientId = 'Enter the client ID';
  if (draft.clientSecret === '') problems.clientSecret = 'Enter the client secret';
  const allowedDomains = checkDomains(draft.domains, problems);
  const request: CreateSsoProviderRequest = {
    slug: draft.slug,
    displayName: draft.displayName.trim(),
    issuer: draft.issuer.trim(),
    clientId: draft.clientId.trim(),
    clientSecret: draft.clientSecret,
    allowedDomains: allowedDomains ?? [],
    passwordLogin: draft.passwordLogin,
  };
  if (Object.keys(problems).length > 0) return { request: null, problems };
  const parsed = CreateSsoProviderRequestSchema.safeParse(request);
  if (!parsed.success) {
    return { request: null, problems: { displayName: parsed.error.issues[0]?.message } };
  }
  return { request, problems: null };
}

/**
 * Checks the changes to a provider before they are sent.
 *
 * @param draft - The form.
 * @returns The request (only what may change; the secret only when typed),
 *   or the problems by field.
 */
export function checkProviderChanges(
  draft: SsoProviderDraft,
):
  | { request: UpdateSsoProviderRequest; problems: null }
  | { request: null; problems: SsoDraftProblems } {
  const problems: SsoDraftProblems = {};
  if (draft.displayName.trim() === '') problems.displayName = 'Enter the name the login page shows';
  const allowedDomains = checkDomains(draft.domains, problems);
  if (Object.keys(problems).length > 0 || allowedDomains === null) {
    return { request: null, problems };
  }
  return {
    request: {
      displayName: draft.displayName.trim(),
      allowedDomains,
      passwordLogin: draft.passwordLogin,
      ...(draft.clientSecret === '' ? {} : { clientSecret: draft.clientSecret }),
    },
    problems: null,
  };
}
