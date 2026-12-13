import { EnvValueSchema, type ExternalSecretReference } from '@app/protocol';
import {
  ENVIRONMENT_KEY_VARIABLE,
  type EnvironmentKeys,
  openValue,
  sealValue,
} from './environment-cipher.js';
import { apiError } from '../common/api-error.js';

/** Resolves a write-only environment value from the provider's source. */
export interface SecretsProvider<Source> {
  /**
   * Opens or fetches one value.
   *
   * @param source - The sealed row or an organization-scoped external reference.
   * @param signal - Delivery deadline, for providers that make network requests.
   * @returns The plaintext value for this delivery.
   * @throws Error when the value cannot be resolved.
   */
  get(source: Source, signal: AbortSignal): string | Promise<string>;
}

/** Columns of an environment entry that may contain a sealed value. */
export interface SealedSecret {
  /** Scope authenticated with the ciphertext. */
  scope: string;
  /** Variable name authenticated with the ciphertext. */
  name: string;
  /** Ciphertext; null for an unset or external value. */
  value_encrypted: Buffer | null;
  /** Identifier of the instance key that sealed the ciphertext. */
  key_id: string | null;
}

/** Built-in provider using the instance encryption key. */
export class SealedSecretsProvider implements SecretsProvider<SealedSecret> {
  constructor(private readonly keys: EnvironmentKeys) {}

  /**
   * Opens a stored value using the current key or a former key.
   *
   * @param source - Scope, name and stored envelope.
   * @returns The value, or an empty string for an unset entry.
   */
  get({ scope, name, value_encrypted, key_id }: SealedSecret): string {
    if (value_encrypted === null || key_id === null) return '';
    return openValue(this.keys, scope, name, { sealed: value_encrypted, keyId: key_id });
  }

  /**
   * Builds the value columns for a write or rotation.
   *
   * @param scope - Scope to authenticate with the ciphertext.
   * @param name - Variable name.
   * @param value - Plaintext to seal.
   * @returns Ciphertext, key id and the length for quota checks.
   * @throws HttpException for a set value when storage encryption is unavailable.
   */
  seal(scope: string, name: string, value: string) {
    if (value === '') return { value_encrypted: null, key_id: null, value_length: 0 };
    if (this.keys.current === null) {
      throw apiError(
        409,
        `Environment values cannot be stored: the server has no ${ENVIRONMENT_KEY_VARIABLE}`,
        { code: 'encryption_key_missing' },
      );
    }
    const { sealed, keyId } = sealValue(this.keys.current, scope, name, value);
    return { value_encrypted: sealed, key_id: keyId, value_length: value.length };
  }
}

/** External reference with its tenant scope supplied by the server. */
export interface ScopedSecretReference extends ExternalSecretReference {
  /** Id of the organization that owns the variable. */
  organizationId: string;
}

/** A registry of external providers; tests can supply either adapter independently. */
export type ExternalSecretsProviders = Partial<
  Record<ExternalSecretReference['provider'], SecretsProvider<ScopedSecretReference>>
>;

/** How long an external value may be reused across sandbox deliveries. */
export const EXTERNAL_SECRET_TTL_MS = 30_000;

const MAX_CACHED_VALUES = 256;

/** In-process cache of successful external reads. Postgres holds only the references. */
export class ExternalSecrets {
  private readonly cache = new Map<
    string,
    { value: string; expiresAt: number; timer: NodeJS.Timeout }
  >();

  constructor(private readonly providers: ExternalSecretsProviders) {}

  /**
   * Fetches or reuses a value for an organization-scoped reference.
   *
   * @param source - The organization, provider, path and optional key.
   * @param signal - Deadline for this delivery.
   * @returns A validated, non-empty environment value.
   * @throws Error when no provider is configured, or it supplies no usable value.
   */
  async get(source: ScopedSecretReference, signal: AbortSignal): Promise<string> {
    const key = JSON.stringify([source.organizationId, source.provider, source.path, source.key]);
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value;
    const provider = this.providers[source.provider];
    if (provider === undefined) throw new Error('External secrets provider is unavailable');
    const value = await provider.get(source, signal);
    const parsed = EnvValueSchema.safeParse(value);
    if (!parsed.success || parsed.data === '') throw new Error('External secret is not usable');

    this.evict(key);
    if (this.cache.size >= MAX_CACHED_VALUES) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.evict(oldest.value);
    }
    const timer = setTimeout(() => {
      this.evict(key);
    }, EXTERNAL_SECRET_TTL_MS).unref();
    this.cache.set(key, { value, expiresAt: Date.now() + EXTERNAL_SECRET_TTL_MS, timer });
    return value;
  }

  /** Releases cached values and their timers on server shutdown. */
  onModuleDestroy(): void {
    for (const key of this.cache.keys()) this.evict(key);
  }

  private evict(key: string): void {
    const entry = this.cache.get(key);
    if (entry !== undefined) clearTimeout(entry.timer);
    this.cache.delete(key);
  }
}

/**
 * Selects a named string field from a provider response.
 *
 * @param data - Parsed provider data.
 * @param key - Exact top-level key.
 * @returns The string field.
 * @throws Error when the field is absent or not a string.
 */
export function secretField(data: unknown, key: string): string {
  if (typeof data !== 'object' || data === null || !Object.hasOwn(data, key)) {
    throw new Error('External secret field is missing');
  }
  const value = (data as Record<string, unknown>)[key];
  if (typeof value !== 'string') throw new Error('External secret field must be a string');
  return value;
}
