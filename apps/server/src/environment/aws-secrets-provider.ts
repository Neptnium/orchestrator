import {
  GetSecretValueCommand,
  type GetSecretValueCommandOutput,
} from '@aws-sdk/client-secrets-manager';
import type { ScopedSecretReference, SecretsProvider } from './secrets-provider.js';
import { secretField } from './secrets-provider.js';

/** The AWS SDK operation needed to read the current value of a secret. */
export interface SecretsManagerReader {
  /**
   * Sends a single secret read.
   *
   * @param command - AWS request with the secret's scoped name.
   * @param options - Delivery abort signal.
   * @returns The provider's current secret version.
   */
  send(
    command: GetSecretValueCommand,
    options: { abortSignal: AbortSignal },
  ): Promise<GetSecretValueCommandOutput>;
}

/** Reads AWS Secrets Manager strings, with optional extraction of a JSON field. */
export class AwsSecretsProvider implements SecretsProvider<ScopedSecretReference> {
  constructor(private readonly client: SecretsManagerReader) {}

  /**
   * Reads AWSCURRENT by name within the organization's namespace.
   *
   * @param source - Organization and relative secret name, with an optional JSON key.
   * @param signal - Delivery deadline.
   * @returns The secret string or the selected top-level string field.
   * @throws Error when the secret or field is unavailable.
   */
  async get(source: ScopedSecretReference, signal: AbortSignal): Promise<string> {
    const { SecretString: value } = await this.client.send(
      new GetSecretValueCommand({ SecretId: `${source.organizationId}/${source.path}` }),
      { abortSignal: signal },
    );
    if (value === undefined) throw new Error('AWS secret has no string value');
    return source.key === undefined ? value : secretField(JSON.parse(value) as unknown, source.key);
  }
}
