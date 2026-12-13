import { type EgressRule, parseEgressRule } from '@app/protocol';

/**
 * The installation's default egress allowlist, used where
 * `ORCH_EGRESS_ALLOWLIST` is unset or names `default`.
 *
 * @remarks
 * What agents need to work on a repository: the package registries of the
 * common ecosystems and Debian's archive (agents install with `sudo apt`),
 * the public git hosts the server integrates with, and the model APIs of
 * the agents it runs. The configured git hosts (source control
 * connections, the GitHub App) and the session's repository host are added
 * at each decision; a project adds its own (`ProjectSettings.egress`).
 * Each entry allows ports 80 and 443 (see `parseEgressRule`).
 */
export const DEFAULT_EGRESS_ALLOWLIST: readonly string[] = [
  // Package registries.
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'nodejs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'index.crates.io',
  'static.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'rubygems.org',
  'repo.maven.apache.org',
  'repo1.maven.org',
  'deb.debian.org',
  'security.debian.org',
  'snapshot.debian.org',
  // Public git hosts and their download hosts.
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'gitlab.com',
  // Model APIs: Claude Code, and Codex with an API key or a ChatGPT login.
  'api.anthropic.com',
  'api.openai.com',
  'auth.openai.com',
  'chatgpt.com',
];

/** The word of `ORCH_EGRESS_ALLOWLIST` that stands for {@link DEFAULT_EGRESS_ALLOWLIST}. */
export const DEFAULT_ALLOWLIST_WORD = 'default';

/**
 * Parses the installation's allowlist (`ORCH_EGRESS_ALLOWLIST`).
 *
 * @remarks
 * Rules are separated by commas or white space. The word `default` stands
 * for {@link DEFAULT_EGRESS_ALLOWLIST}, so `default,pkgs.example.com` adds
 * one host and `pkgs.example.com` alone replaces the list. Unset or empty:
 * the default list. Duplicates are kept once.
 *
 * @param text - The variable's value, or undefined when unset.
 * @returns The rules.
 * @throws Error naming every entry that is not a rule (see `parseEgressRule`).
 */
export function parseEgressAllowlist(text: string | undefined): EgressRule[] {
  const words = (text ?? '').split(/[\s,]+/).filter((word) => word !== '');
  const expanded = words.length === 0 ? [DEFAULT_ALLOWLIST_WORD] : words;
  const rules = new Map<string, EgressRule>();
  const invalid: string[] = [];
  for (const word of expanded) {
    const entries =
      word.toLowerCase() === DEFAULT_ALLOWLIST_WORD ? DEFAULT_EGRESS_ALLOWLIST : [word];
    for (const entry of entries) {
      const rule = parseEgressRule(entry);
      if (rule === null) invalid.push(entry);
      else rules.set(`${rule.wildcard ? '*.' : ''}${rule.host}|${rule.port ?? ''}`, rule);
    }
  }
  if (invalid.length > 0) {
    throw new Error(
      `expected host names, *.domain or IP addresses with an optional :port, got ${invalid
        .map((entry) => JSON.stringify(entry.slice(0, 80)))
        .join(', ')}`,
    );
  }
  return [...rules.values()];
}

/**
 * The rule that allows a repository's host, for the sessions cloning it
 * and for a configured git host.
 *
 * @param url - An `http(s)` URL (a repository URL or a connection's base URL).
 * @returns A rule for its host (its explicit port, or ports 80 and 443), or
 *   null when the URL is not `http(s)` or its host is not one.
 */
export function urlHostRule(url: string): EgressRule | null {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null;
  return parseEgressRule(
    parsed.port === '' ? parsed.hostname : `${parsed.hostname}:${parsed.port}`,
  );
}
