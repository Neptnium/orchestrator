import { isAllowed } from '@app/protocol';
import { organizationActor } from '../organizations/access';
import {
  type ModelGatewayApi,
  MODEL_ROUTING_SETTINGS_PATH,
  type ModelRoutingSettings,
  ModelRoutingSettingsSchema,
  type ModelUpstream,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState, type SubmitEvent } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { Textarea } from '../../ui/Textarea';
import { TextField } from '../../ui/TextField';
import { meQuery } from '../auth/queries';
import { SettingsRow } from '../../ui/SettingsRow';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { sessionKeys } from '../session/queries';

const queryKey = ['settings', 'model-routing'] as const;

const providers = {
  anthropic: [
    ['default', 'Server default'],
    ['anthropic', 'Anthropic direct'],
    ['bedrock', 'Amazon Bedrock'],
    ['vertex', 'Google Vertex AI'],
  ],
  openai: [
    ['default', 'Server default'],
    ['openai', 'OpenAI direct'],
    ['azure', 'Azure OpenAI'],
  ],
} as const;

type Provider = ModelUpstream['provider'] | 'default';

/**
 * Whether a provider is the vendor itself (the server default or its
 * direct API): its data residency and model mapping fields are rarely
 * needed, so they stay out of sight unless a value is stored.
 * @param provider - The provider chosen for an agent.
 * @returns True for the server default, Anthropic direct and OpenAI direct.
 */
function isDirect(provider: Provider): boolean {
  return provider === 'default' || provider === 'anthropic' || provider === 'openai';
}
interface UpstreamDraft {
  provider: Provider;
  url: string;
  region: string;
  regions: string;
  credentialAlias: string;
  roleArn: string;
  project: string;
  deployment: string;
  mapping: string;
}

/**
 * Admin settings for model gateway upstreams and permitted processing regions.
 * @returns The settings page.
 */
export function ModelRoutingPage() {
  return (
    <InstanceSettingsLayout
      title="Model routing"
      description="Choose where Claude Code and Codex send model requests through the gateway."
    >
      <ModelRoutingSettings />
    </InstanceSettingsLayout>
  );
}

/**
 * The model routing form with its states (loading, not an admin, error),
 * shown by the Model routing page and by Settings, Agents and models.
 *
 * @param props - What to show above the form once the admin's settings load.
 * @returns The content.
 */
export function ModelRoutingSettings({ before }: { before?: ReactNode }) {
  const me = useQuery(meQuery());
  const canManage = isAllowed(organizationActor(me.data, null), 'instance.model_routing.manage');
  const settings = useQuery({
    queryKey,
    enabled: canManage,
    queryFn: ({ signal }) =>
      apiJson('GET', MODEL_ROUTING_SETTINGS_PATH, ModelRoutingSettingsSchema, undefined, signal),
  });

  return (
    <>
      {me.isPending || (canManage && settings.isPending) ? (
        <Spinner label="Loading model routing settings" />
      ) : me.isError ? (
        <p role="alert" className="text-red">
          {errorMessage(me.error)}
        </p>
      ) : !canManage ? (
        // An organization administrator edits what may run above it.
        <p className="m-0 text-secondary text-ink-3">
          The server administrator sets model access and routing.
        </p>
      ) : settings.data === undefined ? (
        <div>
          <p role="alert" className="text-red">
            {errorMessage(settings.error)}
          </p>
          <Button
            onClick={() => {
              void settings.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : (
        <>
          {before}
          <RoutingForm initial={settings.data} />
        </>
      )}
    </>
  );
}

function RoutingForm({ initial }: { initial: ModelRoutingSettings }) {
  const queryClient = useQueryClient();
  const [anthropic, setAnthropic] = useState(() => toDraft(initial.anthropic));
  const [openai, setOpenAi] = useState(() => toDraft(initial.openai));
  const [restrict, setRestrict] = useState(initial.allowedRegions !== null);
  const [allowed, setAllowed] = useState(initial.allowedRegions?.join(', ') ?? '');
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  // Shown for a provider that is not direct, or while a restriction is saved
  // or turned on in the draft (the admin must see what the save will send).
  const showResidency =
    restrict ||
    initial.allowedRegions !== null ||
    !isDirect(anthropic.provider) ||
    !isDirect(openai.provider);
  const save = useMutation({
    mutationFn: (body: ModelRoutingSettings) =>
      apiJson('PUT', MODEL_ROUTING_SETTINGS_PATH, ModelRoutingSettingsSchema, body),
    onSuccess: (settings) => {
      queryClient.setQueryData(queryKey, settings);
      void queryClient.invalidateQueries({ queryKey: sessionKeys.drivers });
      setFeedback({ error: false, message: 'Model routing saved.' });
    },
    onError: (error) => {
      setFeedback({ error: true, message: errorMessage(error) });
    },
  });
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    try {
      const parsed = ModelRoutingSettingsSchema.safeParse({
        anthropic: toSettings(anthropic),
        openai: toSettings(openai),
        allowedRegions: restrict ? regionsOf(allowed) : null,
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Error(
          issue === undefined
            ? 'Check the settings fields.'
            : `${issue.path.join('.')} — ${issue.message}`,
        );
      }
      setFeedback(null);
      save.mutate(parsed.data);
    } catch (error) {
      setFeedback({ error: true, message: errorMessage(error) });
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <fieldset disabled={save.isPending} className="flex flex-col gap-4 border-0 p-0">
        {showResidency && (
          <SettingsGroup title="Data residency">
            <SettingsRow
              label="Restrict model requests to allowed processing regions"
              description="Allow model requests only through routes in the regions you select."
              control={({ labelId, descriptionId }) => (
                <input
                  type="checkbox"
                  aria-labelledby={labelId}
                  aria-describedby={descriptionId}
                  checked={restrict}
                  onChange={(event) => {
                    setRestrict(event.target.checked);
                  }}
                />
              )}
            />
            {restrict && (
              <TextField
                className="py-2.5"
                label="Allowed regions"
                hint="Use comma-separated region identifiers. An empty list blocks all gateway routes."
                placeholder="eu-west-1, europe-west4"
                value={allowed}
                onChange={(event) => {
                  setAllowed(event.target.value);
                }}
              />
            )}
          </SettingsGroup>
        )}
        <UpstreamFields
          api="anthropic"
          draft={anthropic}
          stored={initial.anthropic}
          restrict={restrict}
          onChange={setAnthropic}
        />
        <UpstreamFields
          api="openai"
          draft={openai}
          stored={initial.openai}
          restrict={restrict}
          onChange={setOpenAi}
        />
        <div className="flex items-center gap-3">
          <Button type="submit" variant="primary" touchTarget>
            {save.isPending ? 'Saving…' : 'Save routes'}
          </Button>
          {feedback !== null && (
            <span
              role={feedback.error ? 'alert' : 'status'}
              className={feedback.error ? 'text-red' : 'text-ink-2'}
            >
              {feedback.message}
            </span>
          )}
        </div>
      </fieldset>
    </form>
  );
}

function UpstreamFields({
  api,
  draft,
  stored,
  restrict,
  onChange,
}: {
  api: ModelGatewayApi;
  draft: UpstreamDraft;
  /** The saved route, so a field holding a saved value is never hidden. */
  stored: ModelUpstream | null;
  /** Whether model requests are restricted to allowed regions. */
  restrict: boolean;
  onChange: (draft: UpstreamDraft) => void;
}) {
  const label = api === 'anthropic' ? 'Claude Code' : 'Codex';
  const { provider } = draft;
  const set = (key: keyof Omit<UpstreamDraft, 'provider'>, value: string): void => {
    onChange({ ...draft, [key]: value });
  };
  const declaredRegions = provider === 'anthropic' || provider === 'openai' || provider === 'azure';
  // A direct provider shows its residency and mapping fields only when they
  // matter (a restriction is on) or hold a saved value. Hidden values stay in
  // the draft and are saved unchanged.
  const saved = stored?.provider === provider ? toDraft(stored) : null;
  const showRegions =
    declaredRegions && (!isDirect(provider) || restrict || (saved?.regions ?? '') !== '');
  const showMapping =
    provider !== 'default' && (!isDirect(provider) || (saved?.mapping ?? '') !== '');
  return (
    <SettingsGroup title={label} className="flex flex-col gap-3 pb-3">
      <SettingsRow
        label="Provider"
        description={
          provider === 'default'
            ? 'The server default has no verified processing region.'
            : 'Select the upstream service that processes requests.'
        }
        control={({ labelId, descriptionId }) => (
          <select
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            value={provider}
            className="h-[34px] rounded-control border border-input-stroke bg-surface px-2.5 text-ui text-ink"
            onChange={(event) => {
              onChange({ ...toDraft(null), provider: event.target.value as Provider });
            }}
          >
            {providers[api].map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        )}
      />
      {declaredRegions && (
        <TextField
          label={provider === 'azure' ? 'Azure resource endpoint' : 'API base URL'}
          type="url"
          required
          placeholder="https://"
          value={draft.url}
          onChange={(event) => {
            set('url', event.target.value);
          }}
        />
      )}
      {showRegions && (
        <TextField
          label="Processing regions"
          hint="Enter every location that can process requests, using comma-separated identifiers."
          value={draft.regions}
          onChange={(event) => {
            set('regions', event.target.value);
          }}
        />
      )}
      {provider === 'azure' && (
        <TextField
          label="Default deployment"
          required
          value={draft.deployment}
          onChange={(event) => {
            set('deployment', event.target.value);
          }}
        />
      )}
      {(provider === 'bedrock' || provider === 'vertex') && (
        <TextField
          label="Region"
          required
          value={draft.region}
          onChange={(event) => {
            set('region', event.target.value);
          }}
        />
      )}
      {provider === 'vertex' && (
        <TextField
          label="Google Cloud project"
          required
          value={draft.project}
          onChange={(event) => {
            set('project', event.target.value);
          }}
        />
      )}
      {provider === 'bedrock' && (
        <TextField
          label="AWS role ARN"
          hint="Optional. Leave blank to use the server’s AWS environment credentials directly."
          value={draft.roleArn}
          onChange={(event) => {
            set('roleArn', event.target.value);
          }}
        />
      )}
      {provider !== 'default' && provider !== 'bedrock' && (
        <TextField
          label="Credential alias"
          hint={
            provider === 'anthropic' || provider === 'openai'
              ? 'Use a server credential alias for URLs that differ from the server default. Enter the uppercase suffix of the environment variable.'
              : 'Optional uppercase suffix for the provider’s server environment variable.'
          }
          value={draft.credentialAlias}
          onChange={(event) => {
            set('credentialAlias', event.target.value);
          }}
        />
      )}
      {showMapping && (
        <Textarea
          label="Model ID mapping"
          placeholder="client-model=provider-model"
          rows={3}
          value={draft.mapping}
          onChange={(event) => {
            set('mapping', event.target.value);
          }}
        />
      )}
    </SettingsGroup>
  );
}

function toDraft(upstream: ModelUpstream | null): UpstreamDraft {
  return {
    provider: upstream?.provider ?? 'default',
    url:
      upstream !== null && 'baseUrl' in upstream
        ? upstream.baseUrl
        : upstream?.provider === 'azure'
          ? upstream.endpoint
          : '',
    region: upstream !== null && 'region' in upstream ? upstream.region : '',
    regions: upstream !== null && 'regions' in upstream ? upstream.regions.join(', ') : '',
    credentialAlias:
      upstream !== null && 'credentialAlias' in upstream ? (upstream.credentialAlias ?? '') : '',
    roleArn: upstream?.provider === 'bedrock' ? (upstream.roleArn ?? '') : '',
    project: upstream?.provider === 'vertex' ? upstream.project : '',
    deployment: upstream?.provider === 'azure' ? upstream.deployment : '',
    mapping: Object.entries(upstream?.modelMap ?? {})
      .map(([client, model]) => `${client}=${model}`)
      .join('\n'),
  };
}

function regionsOf(text: string): string[] {
  return [
    ...new Set(
      text
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}

function toSettings(draft: UpstreamDraft): ModelUpstream | null {
  const { provider } = draft;
  if (provider === 'default') return null;
  const mapping = new Map<string, string>();
  for (const row of draft.mapping
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)) {
    const [client, model, ...extra] = row.split('=').map((part) => part.trim());
    if (!client || !model || extra.length > 0)
      throw new Error('Use client-model=provider-model on each mapping line.');
    if (mapping.has(client)) throw new Error('Map each client model only once.');
    mapping.set(client, model);
  }
  const modelMap = Object.fromEntries(mapping);
  const credentialAlias = draft.credentialAlias.trim() || undefined;
  const regions = regionsOf(draft.regions);
  const region = draft.region.trim();
  switch (provider) {
    case 'anthropic':
    case 'openai':
      return { provider, baseUrl: draft.url.trim(), regions, credentialAlias, modelMap };
    case 'bedrock':
      return { provider, region, roleArn: draft.roleArn.trim() || undefined, modelMap };
    case 'vertex':
      return { provider, region, project: draft.project.trim(), credentialAlias, modelMap };
    case 'azure':
      return {
        provider,
        endpoint: draft.url.trim(),
        deployment: draft.deployment.trim(),
        regions,
        credentialAlias,
        modelMap,
      };
  }
}
