/** Text that replaces a redacted secret. */
export const REDACTED = '[redacted]';

/**
 * Environment variables that hold credentials. Their values are registered
 * for redaction, and child processes only get the ones they need.
 */
export const SECRET_ENV_NAMES = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'ORCH_RUNNER_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
] as const;

/** Values shorter than this are not treated as secrets (too likely to match ordinary text). */
const MIN_SECRET_LENGTH = 8;

/**
 * Removes known secret values from text and structured data.
 *
 * @remarks
 * The single place where redaction rules live (F07). The runner and the
 * server each keep one process-wide instance, fill it with the values they
 * hold (tokens, passwords), and apply it where data leaves the process: log
 * lines, event payloads, outbound frames. It only knows exact values; it does
 * not guess at credential-shaped text.
 */
export class SecretRedactor {
  private values: string[] = [];

  /**
   * Registers a secret value. Empty or short values are ignored.
   *
   * @remarks
   * Its JSON-escaped form is registered too (when it differs), so text that
   * was already serialised (a log line, a frame) is redacted as well as the
   * raw value.
   *
   * @param value - The secret.
   */
  add(value: string | null | undefined): void {
    if (value === undefined || value === null || value.length < MIN_SECRET_LENGTH) return;
    const forms = [value, JSON.stringify(value).slice(1, -1)];
    const added = forms.filter((form, index) => forms.indexOf(form) === index);
    const fresh = added.filter((form) => !this.values.includes(form));
    if (fresh.length === 0) return;
    // Longest first, so a secret that contains another is replaced whole.
    this.values = [...this.values, ...fresh].sort((a, b) => b.length - a.length);
  }

  /**
   * Registers the values of the known secret variables of an environment.
   *
   * @param env - Environment, usually `process.env`.
   */
  addFromEnv(env: Record<string, string | undefined>): void {
    for (const name of SECRET_ENV_NAMES) this.add(env[name]);
  }

  /**
   * Replaces every registered secret in a string.
   *
   * @param text - Text.
   * @returns The text with each secret replaced by {@link REDACTED}.
   */
  redact(text: string): string {
    let result = text;
    for (const value of this.values) {
      if (result.includes(value)) result = result.split(value).join(REDACTED);
    }
    return result;
  }

  /**
   * Like {@link SecretRedactor.redact}, for text whose end may not have
   * arrived yet (an unterminated stream line): a tail that is the start of a
   * registered secret (4 characters or more) is replaced too, since the rest
   * of the secret would follow in the next read.
   *
   * @param text - Text that may end in the middle of a secret.
   * @returns The text with whole secrets and a partial trailing one replaced.
   */
  redactPartialTail(text: string): string {
    const result = this.redact(text);
    for (const value of this.values) {
      for (let length = Math.min(value.length - 1, result.length); length >= 4; length -= 1) {
        if (result.endsWith(value.slice(0, length))) {
          return `${result.slice(0, result.length - length)}${REDACTED}`;
        }
      }
    }
    return result;
  }

  /**
   * Returns a copy of a JSON-like value with every string redacted.
   *
   * @param value - Value (objects, arrays, strings, numbers, booleans, null).
   * @returns The redacted copy; the input is not modified.
   */
  redactDeep<T>(value: T): T {
    if (this.values.length === 0) return value;
    if (typeof value === 'string') return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((item: unknown) => this.redactDeep(item)) as T;
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, this.redactDeep(item as unknown)]),
      ) as T;
    }
    return value;
  }
}
