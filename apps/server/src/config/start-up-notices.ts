import { createDatabase } from '../db/database.js';
import { ENVIRONMENT_GITHUB_APP_AREA } from '../source-control/environment-connection.js';
import type { AppConfig } from './config.js';
import { type EnvironmentNotice, legacyEnvironmentNotices } from './legacy-environment.js';

/** Longest wait for the import marks before the server starts. */
export const IMPORT_MARKS_TIMEOUT_MS = 5000;

/** What the server says at start-up about the GitHub App of its environment. */
export interface GitHostNotice {
  /** `error` when the App was refused, `warn` when it no longer matters. */
  readonly level: 'warn' | 'error';
  /** The message, without any value. */
  readonly message: string;
  /** What is wrong, naming variables only, and where connections live now. */
  readonly fields: { readonly problems: readonly string[]; readonly page: string };
}

/**
 * Message about hardened isolation asked by the environment on Kubernetes
 * without the kubelet's PID limit that guards it.
 */
export const HARDENED_UNGUARDED_MESSAGE =
  'hardened sandboxes cannot start: the environment asks for hardened isolation on Kubernetes without a kubelet podPidsLimit that covers a sandbox. No hardened pod is created until ORCH_KUBERNETES_POD_PIDS_LIMIT declares it';

/** Message about an App of the environment that was never imported and is not valid. */
export const GIT_HOST_REFUSED_MESSAGE =
  'the GitHub App of the environment was refused: its variables are not valid. It is not used and was not imported; add the connection in the app';

/** Message about variables of an App that was imported before: they no longer matter. */
export const GIT_HOST_NOT_VALID_MESSAGE =
  'the GitHub App variables of the environment are not valid: they are ignored. The connection saved in the app applies';

/**
 * Reads which imports of the environment were recorded before this start:
 * the settings areas, the GitHub App and the agent credentials.
 *
 * @remarks
 * Read before the server starts, since the start itself runs the imports:
 * a value that is not valid was a risk only while the environment still
 * decided. Never fails and never waits long. Without an answer (a first
 * start before the migrations, a database that does not answer) nothing
 * counts as imported, which is the strict side; the server's own start
 * reports a database it cannot reach.
 * @param databaseUrl - Postgres connection string.
 * @param timeoutMs - Longest wait, in milliseconds.
 * @returns The names recorded in `installation_settings_imports`.
 */
export async function readImportMarks(
  databaseUrl: string,
  timeoutMs = IMPORT_MARKS_TIMEOUT_MS,
): Promise<Set<string>> {
  const db = createDatabase(databaseUrl, 1);
  let timer: NodeJS.Timeout | undefined;
  try {
    const rows = await Promise.race([
      db.selectFrom('installation_settings_imports').select('area').execute(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('timeout'));
        }, timeoutMs);
      }),
    ]);
    return new Set(rows.map(({ area }) => area));
  } catch {
    return new Set();
  } finally {
    clearTimeout(timer);
    void db.destroy().catch(() => undefined);
  }
}

/**
 * Lists what the server logs once, at start-up, about the variables that
 * left its environment: see {@link legacyEnvironmentNotices}, plus the
 * GitHub App of the environment when it is not valid, and hardened isolation
 * the cluster cannot guard.
 *
 * @remarks
 * A value that is not valid is an error while the environment would still
 * have decided (its import was not recorded before this start), and a
 * warning afterwards. Messages name variables and pages, never values.
 * @param env - Environment, usually `process.env`.
 * @param config - The configuration loaded from it.
 * @param imported - The import marks read before the start ({@link readImportMarks}).
 * @returns The notices, none when the environment is clean.
 */
export function startUpNotices(
  env: NodeJS.ProcessEnv,
  config: Pick<AppConfig, 'gitHostProblems' | 'sandbox'>,
  imported: ReadonlySet<string>,
): (EnvironmentNotice | GitHostNotice)[] {
  const notices: (EnvironmentNotice | GitHostNotice)[] = legacyEnvironmentNotices(env, imported);
  // The configuration used to stop here. The Kubernetes provider refuses
  // each hardened pod it cannot guard, so nothing runs unguarded; this says
  // why, while the environment still decides the isolation. Afterwards the
  // setting does, and its page refuses the same combination.
  const { provider, profile, pidsLimit, kubernetes } = config.sandbox;
  if (
    !imported.has('sandboxes') &&
    provider === 'kubernetes' &&
    profile === 'hardened' &&
    (kubernetes.podPidsLimit === undefined || kubernetes.podPidsLimit > pidsLimit)
  ) {
    notices.push({
      level: 'error',
      message: HARDENED_UNGUARDED_MESSAGE,
      fields: {
        variables: [
          { variable: 'ORCH_SANDBOX_PROFILE', page: 'Settings › Sandboxes › Isolation' },
          { variable: 'ORCH_SANDBOX_PIDS_LIMIT', page: 'Settings › Sandboxes › Size' },
        ],
      },
    });
  }
  if (config.gitHostProblems.length > 0) {
    const settled = imported.has(ENVIRONMENT_GITHUB_APP_AREA);
    notices.push({
      level: settled ? 'warn' : 'error',
      message: settled ? GIT_HOST_NOT_VALID_MESSAGE : GIT_HOST_REFUSED_MESSAGE,
      fields: { problems: config.gitHostProblems, page: 'Settings › Source control' },
    });
  }
  return notices;
}
