import {
  AgentModelSchema,
  type AgentKeyProvider,
  type AgentModel,
  MAX_AGENT_MODELS,
} from '@app/protocol';
import { z } from 'zod';

const VendorPage = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      display_name: z.string().optional(),
      created: z.number().optional(),
    }),
  ),
  has_more: z.boolean().optional(),
  last_id: z.string().nullable().optional(),
});

const OPENAI_TEXT_MODEL =
  /^(?:gpt-\d|o\d|codex)(?!.*(?:audio|realtime|transcribe|tts|image|search|embed|moderation))/i;
const CLAUDE_FAMILY = /^claude-(\D+?)-\d/;

/** A vendor rejected an otherwise configured key. */
export class VendorModelCredentialRejected extends Error {}

/**
 * Fetches account-visible model IDs through the configured vendor API without inference.
 * @param provider - Owner of the account key.
 * @param baseUrl - Administrator-configured upstream, without a trailing slash.
 * @param key - Decrypted only for this call.
 * @param previous - Last model report, for capabilities the list endpoint omits.
 * @param attempt - Cancels the request when its queue job is no longer active.
 * @returns Models the driver can offer, in provider order.
 */
export async function fetchVendorModels(
  provider: AgentKeyProvider,
  baseUrl: string,
  key: string,
  previous: readonly AgentModel[],
  attempt: AbortSignal,
): Promise<AgentModel[]> {
  const headers =
    provider === 'anthropic'
      ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
      : { authorization: `Bearer ${key}` };
  const signal = AbortSignal.any([attempt, AbortSignal.timeout(12_000)]);
  const known = new Map(previous.map((model) => [model.id, model]));
  const rows = new Map<string, z.infer<typeof VendorPage>['data'][number]>();
  const cursors = new Set<string>();
  let cursor: string | null | undefined;
  do {
    const url = new URL(`${baseUrl}/v1/models`);
    if (provider === 'anthropic') {
      url.searchParams.set('limit', MAX_AGENT_MODELS.toString());
      if (cursor != null) url.searchParams.set('after_id', cursor);
    }
    const response = await fetch(url, { headers, signal, redirect: 'error' });
    if (response.status === 401 || response.status === 403)
      throw new VendorModelCredentialRejected();
    if (!response.ok) throw new Error('Model vendor request failed');
    const page = VendorPage.parse(await response.json());
    for (const row of page.data) {
      if (row.id.includes(key) || row.display_name?.includes(key) === true) continue;
      if (provider === 'anthropic' || OPENAI_TEXT_MODEL.test(row.id)) rows.set(row.id, row);
    }
    cursor = page.has_more === true ? page.last_id : null;
    if (
      cursor == null ||
      cursors.has(cursor) ||
      cursors.size === 5 ||
      rows.size >= MAX_AGENT_MODELS
    )
      break;
    cursors.add(cursor);
  } while (provider === 'anthropic');
  const families = new Set<string>();
  const ordered = [...rows.values()];
  if (provider === 'openai') ordered.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  return ordered
    .flatMap((row, index) => {
      const existing = known.get(row.id);
      const family = CLAUDE_FAMILY.exec(row.id)?.[1];
      const featured = family === undefined ? index < 4 : !families.has(family);
      if (family !== undefined) families.add(family);
      const model = AgentModelSchema.safeParse({
        ...existing,
        id: row.id,
        label: row.display_name ?? existing?.label ?? row.id,
        featured: existing?.featured ?? featured,
      });
      return model.success ? [model.data] : [];
    })
    .slice(0, MAX_AGENT_MODELS);
}

const GeminiPage = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      displayName: z.string(),
      supportedGenerationMethods: z.array(z.string()),
    }),
  ),
  nextPageToken: z.string().optional(),
});

/**
 * Lists Gemini API models with text generation support using the account's AI Studio key.
 * @param key - Gemini API key.
 * @param attempt - Cancels the request when its queue job is no longer active.
 * @returns Available Gemini driver models.
 */
export async function fetchGeminiModels(key: string, attempt: AbortSignal): Promise<AgentModel[]> {
  const result = new Map<string, AgentModel>();
  const signal = AbortSignal.any([attempt, AbortSignal.timeout(12_000)]);
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
    url.searchParams.set('pageSize', MAX_AGENT_MODELS.toString());
    if (cursor !== undefined) url.searchParams.set('pageToken', cursor);
    const response = await fetch(url, {
      headers: { 'x-goog-api-key': key },
      signal,
      redirect: 'error',
    });
    if ([400, 401, 403].includes(response.status)) throw new VendorModelCredentialRejected();
    if (!response.ok) throw new Error('Model vendor request failed');
    const page = GeminiPage.parse(await response.json());
    for (const model of page.models) {
      if (model.name.includes(key) || model.displayName.includes(key)) continue;
      if (
        !model.name.startsWith('models/gemini-') ||
        !model.supportedGenerationMethods.includes('generateContent')
      )
        continue;
      const parsed = AgentModelSchema.safeParse({
        id: model.name.slice('models/'.length),
        label: model.displayName,
        featured: result.size < 4,
      });
      if (parsed.success && !result.has(parsed.data.id)) result.set(parsed.data.id, parsed.data);
    }
    cursor = page.nextPageToken;
    if (cursor === undefined || cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursors.size <= 5 && result.size < MAX_AGENT_MODELS);
  return [...result.values()].slice(0, MAX_AGENT_MODELS);
}
