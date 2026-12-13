import { randomUUID } from 'node:crypto';
import { DEFAULT_ORGANIZATION_NAME, DEFAULT_ORGANIZATION_SLUG, type Me } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx, Tx } from '../db/database.js';
