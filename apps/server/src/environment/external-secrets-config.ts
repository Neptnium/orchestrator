import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { AwsSecretsProvider } from './aws-secrets-provider.js';
import type { ExternalSecretsProviders } from './secrets-provider.js';
import { VaultSecretsProvider, type VaultSecretsOptions } from './vault-secrets-provider.js';

/** Explicit AWS credentials from the server environment. */
export interface AwsKeyCredentials {
  /** AWS access key identifier. */
  accessKeyId: string;
  /** Secret key paired with the access key identifier. */
  secretAccessKey: string;
  /** Session token when temporary credentials are used. */
  sessionToken?: string;
}

/** Server-only configuration of external environment providers. */
export interface ExternalSecretsConfig {
  /** Vault KV v2, if enabled. */
  vault: VaultSecretsOptions | null;
  /** AWS Secrets Manager, if enabled; absent keys use the SDK workload credentials. */
  aws: { region: string; credentials?: AwsKeyCredentials } | null;
}

/**
 * Reads provider configuration without contacting external services.
 *
 * @param env - Server environment.
 * @returns Provider settings and server-side credentials.
 * @throws Error when enabled provider configuration is incomplete.
 */
export function readExternalSecretsConfig(env: NodeJS.ProcessEnv): ExternalSecretsConfig {
  let vault: VaultSecretsOptions | null = null;
  const address = env.ORCH_VAULT_ADDR;
  if (address) {
    const token = env.ORCH_VAULT_TOKEN;
    const roleId = env.ORCH_VAULT_ROLE_ID;
    const secretId = env.ORCH_VAULT_SECRET_ID;
    if (token) vault = { address, auth: token, mount: env.ORCH_VAULT_KV_MOUNT || 'secret' };
    else if (roleId && secretId)
      vault = {
        address,
        auth: { roleId, secretId },
        mount: env.ORCH_VAULT_KV_MOUNT || 'secret',
      };
    else
      throw new Error(
        'Vault needs ORCH_VAULT_TOKEN or both ORCH_VAULT_ROLE_ID and ORCH_VAULT_SECRET_ID',
      );
  }

  let aws: ExternalSecretsConfig['aws'] = null;
  const region = env.ORCH_AWS_SECRETS_REGION;
  if (region) {
    const {
      AWS_ACCESS_KEY_ID: accessKeyId,
      AWS_SECRET_ACCESS_KEY: secretAccessKey,
      AWS_SESSION_TOKEN: sessionToken,
    } = env;
    if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
      throw new Error('AWS access keys need both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY');
    }
    aws =
      accessKeyId && secretAccessKey
        ? {
            region,
            credentials: {
              accessKeyId,
              secretAccessKey,
              ...(sessionToken ? { sessionToken } : {}),
            },
          }
        : { region };
  }
  return { vault, aws };
}

/**
 * Builds the configured external provider clients.
 *
 * @param config - Server-only provider settings.
 * @returns External clients that resolve values on demand.
 */
export function externalSecretsProviders(config: ExternalSecretsConfig): ExternalSecretsProviders {
  const providers: ExternalSecretsProviders = {};
  if (config.vault !== null) providers.vault = new VaultSecretsProvider(config.vault);
  if (config.aws !== null) {
    providers.aws = new AwsSecretsProvider(
      new SecretsManagerClient({ ...config.aws, maxAttempts: 1 }),
    );
  }
  return providers;
}
