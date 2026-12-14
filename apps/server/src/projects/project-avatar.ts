import { createHash } from 'node:crypto';
import type { Project } from '@app/protocol';
import { sql } from 'kysely';
import { avatarMediaType, MAX_AVATAR_BYTES } from '../auth/profile-avatar.js';
import type { Db } from '../db/database.js';
import type { ProjectRow } from '../db/schema.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import type {
  SourceControlRegistry,
  SourceControlServing,
} from '../source-control/source-control-registry.js';

const LOOKUP_TTL_MS = 24 * 60 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 2_500;

type AvatarLookup = Required<Omit<ProjectRow['repository_avatar'], 'enabled'>>;

function isStale(avatar: ProjectRow['repository_avatar']): boolean {
  return avatar.checkedAt === undefined || Date.now() - avatar.checkedAt >= LOOKUP_TTL_MS;
}

function providerAvatarUrl(serving: SourceControlServing, value?: string): string | null {
  if (!value) return null;
  const { provider } = serving;
  const base = URL.parse(provider.connection.baseUrl);
  if (base === null) return null;
  const url = URL.parse(value, base.href);
  if (url === null || url.username || url.password || url.hash) return null;

  if (provider.provider === 'github') {
    const publicCdn = url.origin === 'https://avatars.githubusercontent.com';
    const enterprise = url.origin === base.origin && url.protocol === 'https:';
    if ((!publicCdn && !enterprise) || !/^\/(?:avatars\/)?u\/\d+$/.test(url.pathname)) return null;
    for (const [key, value] of url.searchParams) {
      if (!['s', 'v'].includes(key) || !/^\d{1,5}$/.test(value)) return null;
    }
    return url.href;
  }
  if (provider.provider !== 'gitlab') return null;
  if (
    ['https://secure.gravatar.com', 'https://www.gravatar.com', 'https://gravatar.com'].includes(
      url.origin,
    ) &&
    /^\/avatar\/[a-f0-9]{32,64}$/i.test(url.pathname)
  ) {
    // Gravatar's size and built-in defaults are optional. Drop all query data.
    url.search = '';
    return url.href;
  }
  if (url.search) return null;
  // Only reach avatar paths on the configured GitLab host. Never follow redirects.
  return url.origin === base.origin &&
    /^\/uploads\/(?:-\/)?system\/(?:group|user)\/avatar\/\d+\/[\w.%-]+$/.test(url.pathname) &&
    !/%(?:2f|5c|25)/i.test(url.pathname)
    ? url.href
    : null;
}

/**
 * Resolves the canonical repository's owner avatar through a granted connection.
 * @param registry - Source control connections.
 * @param organizationId - Organization allowed to use the repository.
 * @param repository - Primary checkout, with any selected connection.
 * @returns The timestamped lookup result, including a miss.
 */
export async function resolveProjectAvatar(
  registry: SourceControlRegistry,
  organizationId: string,
  repository: { repoUrl: string; connectionId: string | null },
): Promise<AvatarLookup> {
  let url: string | null = null;
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    if (repository.connectionId === null) {
      url = await registry.useRepository(
        repository.repoUrl,
        organizationId,
        (serving) => Promise.resolve(providerAvatarUrl(serving, serving.canonical.ownerAvatarUrl)),
        signal,
      );
    } else {
      const serving = (await registry.forRepository(repository.repoUrl, organizationId)).find(
        ({ provider }) => provider.connectionId === repository.connectionId,
      );
      if (serving !== undefined) {
        const { found } = await registry.resolveGranted(serving, organizationId, signal);
        url = providerAvatarUrl(serving, found.ownerAvatarUrl);
      }
    }
  } catch (error) {
    if (!(error instanceof GitHostError)) throw error;
  }
  return { url, checkedAt: Date.now() };
}

/**
 * Maps the stored avatar preference to the project's same-origin image route.
 * @param project - Project whose avatar will be displayed.
 * @returns The preference and, when there is an image or a stale lookup, its route.
 */
export function projectAvatarOf(project: ProjectRow): NonNullable<Project['repositoryAvatar']> {
  const avatar = project.repository_avatar;
  const version = createHash('sha256')
    .update(project.repo_url)
    .update('\0')
    .update(avatar.url ?? '')
    .digest('hex')
    .slice(0, 16);
  return {
    enabled: avatar.enabled,
    url: avatar.url || isStale(avatar) ? `/api/projects/${project.id}/avatar?v=${version}` : null,
  };
}

async function fetchAvatar(url: string): Promise<{ bytes: Buffer; type: string } | null> {
  try {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = response.body as ReadableStream<Uint8Array> | null;
    const reader = body?.getReader();
    if (reader === undefined) return null;
    try {
      if (!response.ok) return null;
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_AVATAR_BYTES) return null;
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks, size);
      const signature = bytes.toString('ascii', 0, 6);
      const type =
        signature === 'GIF87a' || signature === 'GIF89a' ? 'image/gif' : avatarMediaType(bytes);
      return type === null ? null : { bytes, type };
    } finally {
      await reader.cancel();
    }
  } catch {
    return null;
  }
}

/**
 * Serves a cached avatar, refreshing stale URLs on demand without replacing a newer primary.
 * @param db - Database.
 * @param registry - Source control connections.
 * @param project - Project already authorized for the current viewer.
 * @returns A validated raster image, or null when unavailable without authentication.
 */
export async function readProjectAvatar(
  db: Db,
  registry: SourceControlRegistry,
  project: ProjectRow,
): Promise<{ bytes: Buffer; type: string } | null> {
  const saved = project.repository_avatar;
  if (!saved.enabled) return null;
  if (!isStale(saved)) return saved.url ? fetchAvatar(saved.url) : null;

  const primary = await db
    .selectFrom('project_repositories')
    .select(['id', 'repo_url', 'connection_id'])
    .where('project_id', '=', project.id)
    .where('is_primary', '=', true)
    .executeTakeFirst();
  if (primary === undefined || primary.repo_url !== project.repo_url) return null;
  const lookup = await resolveProjectAvatar(registry, project.organization_id, {
    repoUrl: primary.repo_url,
    connectionId: primary.connection_id,
  });
  const refreshed = await db
    .updateTable('projects')
    .set({ repository_avatar: JSON.stringify({ ...saved, ...lookup }) })
    .where('id', '=', project.id)
    .where(
      'repository_avatar',
      '=',
      sql<ProjectRow['repository_avatar']>`${JSON.stringify(saved)}::jsonb`,
    )
    .where((eb) =>
      eb.exists(
        db
          .selectFrom('project_repositories')
          .select('id')
          .where('id', '=', primary.id)
          .where('is_primary', '=', true),
      ),
    )
    .returning('id')
    .executeTakeFirst();
  return refreshed && lookup.url ? fetchAvatar(lookup.url) : null;
}
