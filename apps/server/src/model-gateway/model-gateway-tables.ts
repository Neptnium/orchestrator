import type { ModelGatewayApi } from '@app/protocol';
import type { GeneratedTimestamp, NullableTimestamp, Timestamp } from '../db/schema.js';

/**
 * Table `model_api_keys`: one user's API key for one vendor API, sealed
 * (`environment-cipher.ts`, purpose `model_api_keys`, additional data
 * `<user id>\0<api>`). Never read back in clear except to relay a request.
 */
export interface ModelApiKeysTable {
  /** The key's owner. */
  user_id: string;
  /** The vendor API. */
  api: ModelGatewayApi;
  /** The sealed envelope. */
  sealed: Buffer;
  /** Id of the server key that sealed it. */
  key_id: string;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * Table `model_gateway_tokens`: every gateway token issued, by hash. The
 * token itself only exists in the agent process's environment.
 */
export interface ModelGatewayTokensTable {
  /** SHA-256 (hex) of the token. */
  token_hash: string;
  /** Session whose agent got it. */
  session_id: string;
  /** The vendor API it opens. */
  api: ModelGatewayApi;
  /** The session's sandbox when it was issued. */
  sandbox_id: string;
  /** The sandbox's generation when it was issued. */
  generation: number;
  /** Address of the runner that asked for it, the only one it is accepted from. */
  peer_address: string;
  created_at: GeneratedTimestamp;
  /** Pushed back by each request; past it, the token is refused. */
  expires_at: Timestamp;
  /** Set when a newer token of the session replaced it. */
  revoked_at: NullableTimestamp;
  /** Last request it authorized. */
  last_used_at: NullableTimestamp;
}
