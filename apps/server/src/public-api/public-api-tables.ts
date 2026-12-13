import type { PersonalTokenScope } from '@app/protocol';
import type { GeneratedTimestamp, NullableTimestamp, Timestamp } from '../db/schema.js';

/** The hash and safe metadata of a personal access token. */
export interface PersonalAccessTokensTable {
  id: string;
  user_id: string;
  token_hash: string;
  name: string;
  scopes: PersonalTokenScope[];
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
  last_used_at: NullableTimestamp;
}
