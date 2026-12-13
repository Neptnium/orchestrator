import { LABEL_PREFIX } from '@app/protocol';

/** Label marking a resource as managed by the orchestrator (`orch.managed`). */
export const LABEL_MANAGED = `${LABEL_PREFIX}managed`;
/** Label holding the installation id (`orch.instance`). */
export const LABEL_INSTANCE = `${LABEL_PREFIX}instance`;
/** Label holding the sandbox id (`orch.sandbox.id`). */
export const LABEL_SANDBOX_ID = `${LABEL_PREFIX}sandbox.id`;
/** Label holding the configured image reference on a Docker sandbox (`orch.sandbox.image`). */
export const LABEL_SANDBOX_IMAGE = `${LABEL_PREFIX}sandbox.image`;
/** Label holding the role of a resource (`orch.role`). */
export const LABEL_ROLE = `${LABEL_PREFIX}role`;

/** Mount point of the sandbox volume inside the container. */
export const SANDBOX_DATA_DIR = '/data';

/** UUID pattern for sandbox ids used in resource names and API paths. */
export const SANDBOX_ID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
