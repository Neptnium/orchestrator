import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import {
  SandboxRegistryCredentialSchema,
  sandboxImageRegistry,
  type ProjectSandboxImage,
  type SandboxRegistryCredential,
} from '@app/protocol';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { readSandboxSettings, type SandboxSettings } from '../sandboxes/sandbox-settings.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { openFor, sealFor } from '../environment/environment-cipher.js';

/**
 * Explains why an installation refuses a project's custom image selection.
 * @param config - Current installation policy.
 * @param source - Custom image selection.
 * @returns A user-facing refusal, or null when permitted.
 */
export function sandboxImageRefusal(
  config: Pick<SandboxSettings, 'allowedRegistries' | 'dockerfileBuilds'>,
  source: ProjectSandboxImage,
): string | null {
  if (source.kind === 'dockerfile') {
    return config.dockerfileBuilds ? null : 'Repository Dockerfile builds are disabled';
  }
  const registry = sandboxImageRegistry(source.reference);
  return config.allowedRegistries.has(registry)
    ? null
    : `Sandbox registry ${registry} is not in the administrator's allowlist`;
}

/**
 * Write-only registry login storage. The owning project's route never returns
 * credentials. Only provisioning may open them, for the matching registry.
 */
@Injectable()
export class SandboxRegistryService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Checks whether a project has stored a login, without opening it.
   * @param projectId - Owned project.
   * @param registry - Registry host.
   * @returns Whether credentials are stored.
   */
  async configured(projectId: string, registry: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('project_sandbox_registry_credentials')
      .select('registry')
      .where('project_id', '=', projectId)
      .where('registry', '=', registry)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Seals and stores a registry login, replacing any previous login.
   * @param projectId - Owned project.
   * @param registry - Registry host.
   * @param credential - Write-only login.
   * @returns The configured status.
   * @throws BadRequestException when the registry is outside the allowlist.
   * @throws ConflictException when the server has no encryption key.
   */
  async put(projectId: string, registry: string, credential: SandboxRegistryCredential) {
    if (!(await readSandboxSettings(this.db, this.config)).allowedRegistries.has(registry)) {
      throw new BadRequestException('The registry is not in the administrator’s allowlist');
    }
    const key = this.config.environmentKeys.current;
    if (key === null) {
      throw new ConflictException('Set ORCH_ENVIRONMENT_KEY to store registry credentials');
    }
    const sealed = sealFor(
      'sandbox_registry',
      key,
      `${projectId}\0${registry}`,
      JSON.stringify(credential),
    );
    const values = { value_encrypted: sealed.sealed, key_id: sealed.keyId };
    await this.db
      .insertInto('project_sandbox_registry_credentials')
      .values({ project_id: projectId, registry, ...values })
      .onConflict((conflict) => conflict.columns(['project_id', 'registry']).doUpdateSet(values))
      .execute();
    return { configured: true };
  }

  /**
   * Deletes a registry login if present, including for a registry removed from the allowlist.
   * @param projectId - Owned project.
   * @param registry - Registry host.
   */
  async remove(projectId: string, registry: string): Promise<void> {
    await this.db
      .deleteFrom('project_sandbox_registry_credentials')
      .where('project_id', '=', projectId)
      .where('registry', '=', registry)
      .execute();
  }

  /**
   * Opens a matching registry login and rotates its encryption key if required.
   * @param db - Connection or provisioning transaction.
   * @param projectId - Project being provisioned.
   * @param registry - Allowed registry being pulled.
   * @returns The login, or null for an anonymous pull.
   */
  async read(
    db: DbOrTx,
    projectId: string,
    registry: string,
  ): Promise<SandboxRegistryCredential | null> {
    const row = await db
      .selectFrom('project_sandbox_registry_credentials')
      .select(['value_encrypted', 'key_id'])
      .where('project_id', '=', projectId)
      .where('registry', '=', registry)
      .executeTakeFirst();
    if (row === undefined) return null;
    const aad = `${projectId}\0${registry}`;
    const value = openFor('sandbox_registry', this.config.environmentKeys, aad, {
      sealed: row.value_encrypted,
      keyId: row.key_id,
    });
    const key = this.config.environmentKeys.current;
    if (key !== null && key.id !== row.key_id) {
      const sealed = sealFor('sandbox_registry', key, aad, value);
      await db
        .updateTable('project_sandbox_registry_credentials')
        .set({ value_encrypted: sealed.sealed, key_id: sealed.keyId })
        .where('project_id', '=', projectId)
        .where('registry', '=', registry)
        .where('value_encrypted', '=', row.value_encrypted)
        .execute();
    }
    return SandboxRegistryCredentialSchema.parse(JSON.parse(value));
  }
}
