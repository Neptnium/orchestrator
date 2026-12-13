const PREFIX = {
  anthropic: 'ORCH_MODEL_GATEWAY_ANTHROPIC_API_KEY',
  openai: 'ORCH_MODEL_GATEWAY_OPENAI_API_KEY',
  vertex: 'ORCH_MODEL_GATEWAY_VERTEX_SERVICE_ACCOUNT',
  azure: 'ORCH_MODEL_GATEWAY_AZURE_API_KEY',
} as const;

/** Server-only credentials for configured model providers. */
export interface ModelProviderCredentials {
  /** AWS environment credentials, including the session token when present. */
  aws: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | null;
  /**
   * Looks up a credential by vendor and optional environment alias.
   * @param vendor - The provider whose credential to read.
   * @param alias - Uppercase suffix, or undefined for the provider's default.
   * @returns A credential or null. Direct vendors use the agent credential provider by default.
   */
  key(vendor: keyof typeof PREFIX, alias: string | undefined): string | null;
}

/**
 * Captures only the environment entries used for model authentication.
 * @param env - Server environment used to load configuration.
 * @returns Server-only credentials and a lookup for vendor-specific aliases.
 */
export function modelProviderCredentials(env: NodeJS.ProcessEnv): ModelProviderCredentials {
  const keys = new Map(
    Object.entries(env).filter(
      ([name, value]) =>
        value &&
        Object.values(PREFIX).some((prefix) => name === prefix || name.startsWith(`${prefix}_`)),
    ),
  );
  const azure = env.AZURE_OPENAI_API_KEY || null;
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = env;
  return {
    aws:
      AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY
        ? {
            accessKeyId: AWS_ACCESS_KEY_ID,
            secretAccessKey: AWS_SECRET_ACCESS_KEY,
            ...(AWS_SESSION_TOKEN ? { sessionToken: AWS_SESSION_TOKEN } : {}),
          }
        : null,
    key: (vendor, alias) => {
      if (alias !== undefined) return keys.get(`${PREFIX[vendor]}_${alias}`) ?? null;
      if (vendor === 'azure') return keys.get(PREFIX.azure) ?? azure;
      return vendor === 'vertex' ? (keys.get(PREFIX.vertex) ?? null) : null;
    },
  };
}
