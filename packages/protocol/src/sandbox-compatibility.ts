import { LABEL_PREFIX } from './common.js';

/**
 * Compatibility epoch shared by the server, runner bundle, and sandbox image.
 * Bump it when a runner image from the previous epoch cannot start reliably.
 */
export const SANDBOX_RUNNER_EPOCH = '1';

/** OCI image label that declares the bundled runner's compatibility epoch. */
export const SANDBOX_RUNNER_EPOCH_LABEL = `${LABEL_PREFIX}runner.epoch`;

/** Request header that declares the runner's epoch on both startup channels. */
export const SANDBOX_RUNNER_EPOCH_HEADER = 'x-orch-runner-epoch';

/** Sign-in failures detected by the server during sandbox startup. */
export const SANDBOX_SIGN_IN_FAILURE_CODES = ['image_incompatible', 'runner_timeout'] as const;
