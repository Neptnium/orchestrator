/*
 * What the web app says about the server's encryption key
 * (`ORCH_ENVIRONMENT_KEY`) when it is missing. With Docker Compose the server
 * only gets the variables the compose file lists and the secrets file: a key
 * written in `deploy/compose/.env` never reaches it, and `docker compose
 * restart` does not read env files again. `EncryptionKeyHelp` draws the
 * steps; README.md, "Encryption key", has the details.
 */

/** Where the steps are written in full. */
export const ENCRYPTION_KEY_DOCS = 'README.md, “Encryption key”';

/**
 * The fix in one sentence, for messages that are plain text (an error of a
 * request, a connection's status).
 */
export const ENCRYPTION_KEY_FIX_TEXT = `Put it in the server’s secrets file (with Docker Compose, .env.secrets at the repository root), then recreate the server with docker compose up -d. See ${ENCRYPTION_KEY_DOCS}.`;
