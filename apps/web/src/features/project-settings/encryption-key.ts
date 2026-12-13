/*
 * What the web app says about the server's encryption key
 * (`ORCH_ENVIRONMENT_KEY`) when it is missing or wrong. With Docker Compose
 * the server only gets the variables the compose file lists and the secrets
 * file: a key written in `deploy/compose/.env` never reaches it, and
 * `docker compose restart` does not read env files again. On an installation
 * that already stored values or connections, a new key cannot read them: the
 * key it used must be put back (or given as a former key, to rotate).
 * `EncryptionKeyHelp` draws the steps; README.md, "Encryption key", has the
 * details.
 */

/** Where the steps are written in full. */
export const ENCRYPTION_KEY_DOCS = 'README.md, “Encryption key”';

/**
 * The command that recreates the server so it reads the secrets file again,
 * from the repository root (the compose file is not there, so `-f` is needed).
 */
export const RECREATE_SERVER_COMMAND = 'docker compose -f deploy/compose/docker-compose.yml up -d';

/**
 * The fix for a missing key in a few sentences, for messages that are plain
 * text (an error of a request, a connection's status): the former key first,
 * a new one only for a first setup.
 */
export const ENCRYPTION_KEY_FIX_TEXT = `If this server stored values or connections before, put back the key it used: a new key cannot read them. Otherwise generate one with openssl rand -base64 32. Put it in the server’s secrets file (with Docker Compose, .env.secrets at the repository root), then recreate the server with ${RECREATE_SERVER_COMMAND}. See ${ENCRYPTION_KEY_DOCS}.`;

/**
 * The fix for secrets sealed with another key while the server has one, for
 * an admin who has that key: rotation, which opens them with the former key
 * and seals them again. It continues a sentence ("… and you have the key
 * that sealed them before, add it …"), hence the lowercase start.
 */
export const ENCRYPTION_KEY_ROTATION_TEXT = `add it to ORCH_ENVIRONMENT_PREVIOUS_KEYS in the server’s secrets file, keeping the current key, then recreate the server with ${RECREATE_SERVER_COMMAND}: it seals them again with the current key.`;
