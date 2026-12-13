import type { ScopedSecretReference, SecretsProvider } from './secrets-provider.js';
import { secretField } from './secrets-provider.js';

/** Credentials supplied by the server to the Vault AppRole login endpoint. */
export interface VaultAppRole {
  /** Identifier of the Vault role. */
  roleId: string;
  /** Secret ID issued for the role. */
  secretId: string;
}

/** Configuration of the server's Vault KV v2 client. */
export interface VaultSecretsOptions {
  /** Vault API base URL, configured by the instance operator. */
  address: string;
  /** Single-segment KV v2 mount name. */
  mount: string;
  /** Fixed token or credentials for the AppRole login endpoint. */
  auth: string | VaultAppRole;
}

/** Reads string fields from an organization namespace on a Vault KV v2 mount. */
export class VaultSecretsProvider implements SecretsProvider<ScopedSecretReference> {
  private lease: { token: string; expiresAt: number } | null = null;
  private login: Promise<string> | null = null;

  constructor(
    private readonly options: VaultSecretsOptions,
    private readonly request: typeof fetch = fetch,
  ) {
    const url = URL.parse(options.address);
    if (
      url === null ||
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^[\w-]+$/.test(options.mount)
    ) {
      throw new Error('Invalid Vault address or KV mount');
    }
  }

  /**
   * Reads a KV v2 field from the current version.
   *
   * @param source - Organization and relative secret path, with a field key.
   * @param signal - Delivery deadline.
   * @returns The string field of the Vault secret.
   * @throws Error when Vault refuses the request or the field is absent.
   */
  async get(source: ScopedSecretReference, signal: AbortSignal): Promise<string> {
    if (source.key === undefined) throw new Error('Vault secret field is required');
    const path = [source.organizationId, ...source.path.split('/')]
      .map(encodeURIComponent)
      .join('/');
    const url = this.url(`/${this.options.mount}/data/${path}`);
    const token = await this.token();
    let response = await this.read(url, token, signal);
    if (response.status === 403 && typeof this.options.auth !== 'string') {
      await response.body?.cancel();
      if (this.lease?.token === token) this.lease = null;
      response = await this.read(url, await this.token(), signal);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Vault KV read failed');
    }
    const body = (await response.json()) as { data?: { data?: unknown } } | null;
    return secretField(body?.data?.data, source.key);
  }

  private url(path: string): string {
    return `${this.options.address.replace(/\/+$/, '')}/v1${path}`;
  }

  private read(url: string, token: string, signal: AbortSignal): Promise<Response> {
    return this.request(url, { headers: { 'X-Vault-Token': token }, signal, redirect: 'error' });
  }

  private async token(): Promise<string> {
    const auth = this.options.auth;
    if (typeof auth === 'string') return auth;
    if (this.lease !== null && this.lease.expiresAt > Date.now()) return this.lease.token;
    this.login ??= this.loginAppRole(auth).finally(() => {
      this.login = null;
    });
    return this.login;
  }

  private async loginAppRole(auth: VaultAppRole): Promise<string> {
    const response = await this.request(this.url('/auth/approle/login'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role_id: auth.roleId, secret_id: auth.secretId }),
      redirect: 'error',
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Vault AppRole login failed');
    }
    const body = (await response.json()) as {
      auth?: { client_token?: unknown; lease_duration?: unknown };
    } | null;
    const token = secretField(body?.auth, 'client_token');
    if (token === '') throw new Error('Vault AppRole login returned an empty token');
    const duration = body?.auth?.lease_duration;
    if (typeof duration === 'number' && duration > 0) {
      this.lease = { token, expiresAt: Date.now() + duration * 900 };
    }
    return token;
  }
}
