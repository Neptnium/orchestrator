import type { EgressRule, InstallationAllowedHosts, InstallationSettingArea } from '@app/protocol';
import type { AppConfig } from '../config/config.js';
import type { DbOrTx } from '../db/database.js';
import {
  type InstallationSettingsSnapshot,
  readImportedAreas,
  readInstallationSettings,
} from '../settings/installation-settings-store.js';
import { parseEgressAllowlist } from './egress-allowlist.js';

/** The setting that holds the installation's allowed hosts. */
const ALLOWED_HOSTS_KEY = 'network.allowedHosts';

/**
 * The rules an allowed-hosts setting stands for: the built-in list when it
 * is switched on, then the rules an administrator added.
 *
 * @remarks
 * The built-in list is `DEFAULT_EGRESS_ALLOWLIST`, parsed as the word
 * `default` of `ORCH_EGRESS_ALLOWLIST` was. A rule both lists hold is kept
 * once. An allowlist decides by membership, so the order is only for
 * display.
 *
 * @param hosts - The setting's value.
 * @returns The rules, the built-in ones first.
 */
export function allowedHostRules(hosts: InstallationAllowedHosts): EgressRule[] {
  const rules = new Map<string, EgressRule>();
  const add = (rule: EgressRule) =>
    rules.set(`${rule.wildcard ? '*.' : ''}${rule.host}|${String(rule.port ?? '')}`, rule);
  if (hosts.builtIn) for (const rule of parseEgressAllowlist(undefined)) add(rule);
  for (const { host, wildcard, port } of hosts.rules) add({ host, wildcard, port });
  return [...rules.values()];
}

/**
 * Whether the store decides the allowed hosts yet, by the import's own rule
 * (`environment-import.ts`): once the network area is marked as imported,
 * or once the setting was saved in the app or imported for good.
 *
 * @remarks
 * Before that, the import has not run on this database (or failed): its
 * warning says the environment stays in effect, and it must, since the
 * default list in its place could let sandboxes reach hosts the operator
 * left out of `ORCH_EGRESS_ALLOWLIST`.
 *
 * @param snapshot - The installation settings.
 * @param importedAreas - The areas marked as imported.
 * @returns True when the stored value (or the default) decides.
 */
export function storeDecidesAllowedHosts(
  snapshot: Pick<InstallationSettingsSnapshot, 'stored'>,
  importedAreas: ReadonlySet<string>,
): boolean {
  const row = snapshot.stored.get(ALLOWED_HOSTS_KEY);
  return importedAreas.has('network') || (row !== undefined && row.source !== 'environment');
}

/** The settings and the import marks, as one snapshot of the database gives them. */
export interface AllowedHostsState {
  /** The installation settings. */
  snapshot: InstallationSettingsSnapshot;
  /** The areas marked as imported. */
  importedAreas: Set<InstallationSettingArea>;
}

/**
 * Reads the settings and the import marks from one snapshot.
 *
 * @remarks
 * Two reads in separate snapshots can mix two states: another server's
 * import committing between them would show the mark without the imported
 * value, and the default (the built-in list) would decide in its place.
 * Without a caller's transaction, both reads run in one `repeatable read`
 * transaction. A caller's transaction must give the same guarantee: be
 * `repeatable read`, or hold the settings lock (`lockInstallationSettings`),
 * which the import takes too.
 *
 * @param db - Database, or a transaction as described above.
 * @returns The settings and the marks.
 */
export async function readAllowedHostsState(db: DbOrTx): Promise<AllowedHostsState> {
  const read = async (tx: DbOrTx): Promise<AllowedHostsState> => ({
    snapshot: await readInstallationSettings(tx),
    importedAreas: await readImportedAreas(tx),
  });
  if (db.isTransaction) return read(db);
  return db.transaction().setIsolationLevel('repeatable read').execute(read);
}

/**
 * Reads the installation's egress rules: the allowed hosts of Settings ›
 * Network, from Postgres at each call.
 *
 * @remarks
 * Nothing is cached: an administrator's change applies to the next
 * connection a sandbox opens. Until the store decides (see
 * {@link storeDecidesAllowedHosts}), the configuration's
 * `ORCH_EGRESS_ALLOWLIST` does.
 *
 * @param db - Database, or a transaction as {@link readAllowedHostsState} requires.
 * @param config - The configuration, for the environment's allowlist.
 * @returns The rules every restricted sandbox may reach.
 */
export async function readInstallationEgressRules(
  db: DbOrTx,
  config: Pick<AppConfig, 'egress'>,
): Promise<EgressRule[]> {
  const { snapshot, importedAreas } = await readAllowedHostsState(db);
  if (!storeDecidesAllowedHosts(snapshot, importedAreas)) return [...config.egress.allowlist];
  return allowedHostRules(snapshot.values[ALLOWED_HOSTS_KEY]);
}

/** One read per scope object, see {@link readInstallationEgressRulesOnce}. */
const readsByScope = new WeakMap<object, Promise<EgressRule[]>>();

/**
 * {@link readInstallationEgressRules}, read once for a scope: a caller that
 * needs the rules for many rows of one answer (the live sandbox list)
 * passes an object that lives as long as that answer.
 *
 * @remarks
 * The read is shared, not cached across answers: once the scope object is
 * gone, so is the read.
 *
 * @param scope - An object owned by one answer.
 * @param db - Database or transaction for the read.
 * @param config - The configuration, for the environment's allowlist.
 * @returns The rules every restricted sandbox may reach.
 */
export function readInstallationEgressRulesOnce(
  scope: object,
  db: DbOrTx,
  config: Pick<AppConfig, 'egress'>,
): Promise<EgressRule[]> {
  let read = readsByScope.get(scope);
  if (read === undefined) {
    read = readInstallationEgressRules(db, config);
    readsByScope.set(scope, read);
  }
  return read;
}
