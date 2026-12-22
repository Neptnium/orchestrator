import {
  type AgentsSettings,
  type AgentsSettingsUpdate,
  ProviderBaseUrlInputSchema,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { InheritedField } from '../../ui/InheritedField';
import { SettingsRow } from '../../ui/SettingsRow';
import { Spinner } from '../../ui/Spinner';
import { TextField } from '../../ui/TextField';
import { Toggle } from '../../ui/Toggle';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { sessionKeys } from '../session/queries';
import {
  agentsSettingsKey,
  agentsSettingsQuery,
  updateAgentsSettings,
} from './agents-settings-api';
import { serverDefault, settingOrigin } from './installation-setting';

/** The provider address fields, in display order. */
const PROVIDERS = [
  { field: 'anthropicBaseUrl', key: 'agents.anthropicBaseUrl', label: 'Anthropic' },
  { field: 'openaiBaseUrl', key: 'agents.openaiBaseUrl', label: 'OpenAI' },
] as const;

type AddressField = (typeof PROVIDERS)[number]['field'];

type Drafts = Partial<Record<AddressField, string>>;

/**
 * Drops the drafts of some fields: they show the saved value again.
 * @param drafts - The typed addresses.
 * @param fields - The fields to drop.
 * @returns The other drafts.
 */
function withoutDrafts(drafts: Drafts, fields: readonly AddressField[]): Drafts {
  return Object.fromEntries(
    Object.entries(drafts).filter(([field]) => !fields.includes(field as AddressField)),
  );
}

/**
 * The "Model access" and "Providers" cards of Settings, Agents and models:
 * whether real agents must go through the model gateway, and where the
 * gateway sends each provider's requests. Each value shows the server
 * default it overrides and can go back to it.
 *
 * @returns The two cards, or their loading or error state.
 */
export function ModelAccessSettings() {
  const settings = useQuery(agentsSettingsQuery());
  if (settings.data !== undefined) return <ModelAccessForm settings={settings.data} />;
  if (settings.isError) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-card border border-line px-4 py-4">
        <p role="alert" className="m-0 text-ink-2">
          Could not load the model access settings: {errorMessage(settings.error)}
        </p>
        <Button
          icon="refresh"
          disabled={settings.isFetching}
          onClick={() => {
            void settings.refetch();
          }}
          className="mobile:h-10"
        >
          Retry
        </Button>
      </div>
    );
  }
  return (
    <div className="flex justify-center py-8">
      <Spinner size={18} tone="idle" label="Loading model access settings" />
    </div>
  );
}

function ModelAccessForm({ settings }: { settings: AgentsSettings }) {
  const queryClient = useQueryClient();
  const gatewayLineId = useId();
  // Only the addresses the admin typed: an untouched field shows the current
  // value, so a change saved meanwhile (another tab, another admin) is
  // shown and never sent back.
  const [drafts, setDrafts] = useState<Drafts>({});
  const addressOf = (field: AddressField): string => drafts[field] ?? settings[field].value;
  const [errors, setErrors] = useState<Partial<Record<AddressField, string>>>({});
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const save = useMutation({
    mutationFn: updateAgentsSettings,
    onSuccess: (saved, update) => {
      queryClient.setQueryData(agentsSettingsKey, saved);
      // Which agents can run depends on these settings.
      void queryClient.invalidateQueries({ queryKey: sessionKeys.drivers });
      setDrafts((current) =>
        withoutDrafts(
          current,
          PROVIDERS.filter(({ field }) => update[field] !== undefined).map(({ field }) => field),
        ),
      );
      setFeedback({ error: false, message: 'Saved.' });
    },
    onError: (error) => {
      setFeedback({ error: true, message: errorMessage(error) });
    },
  });
  const send = (update: AgentsSettingsUpdate): void => {
    setFeedback(null);
    save.mutate(update);
  };
  const changed = PROVIDERS.filter(
    ({ field }) => drafts[field] !== undefined && drafts[field] !== settings[field].value,
  );
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const update: AgentsSettingsUpdate = {};
    const found: Partial<Record<AddressField, string>> = {};
    for (const { field } of changed) {
      const parsed = ProviderBaseUrlInputSchema.safeParse(addressOf(field));
      if (parsed.success) update[field] = parsed.data;
      else found[field] = parsed.error.issues[0]?.message ?? 'Enter an http(s) address';
    }
    setErrors(found);
    if (Object.keys(found).length > 0 || changed.length === 0) return;
    send(update);
  };
  const gatewayOnly = settings.gatewayOnly;
  const gatewayOrigin = settingOrigin('agents.gatewayOnly', gatewayOnly);

  return (
    <div className="flex flex-col gap-6">
      <SettingsGroup title="Model access">
        <InheritedField
          id={gatewayLineId}
          className="border-b border-line py-3"
          source={serverDefault(gatewayOnly.defaultValue ? 'On' : 'Off')}
          overridden={gatewayOnly.source !== 'default'}
          resetting={save.isPending}
          resetLabel="Reset gateway only to the server default"
          onReset={() => {
            send({ gatewayOnly: null });
          }}
        >
          <SettingsRow
            className="border-b-0 py-0"
            label="Agents use the model gateway only"
            description={[
              'Agents that start after the change never receive a provider key: every model request goes through the gateway, which adds the key, checks budgets and records usage, and Gemini CLI cannot start. An agent already running keeps its access until it restarts.',
              gatewayOrigin,
            ]
              .filter(Boolean)
              .join(' ')}
            control={({ labelId, descriptionId }) => (
              <Toggle
                aria-labelledby={labelId}
                aria-describedby={`${descriptionId} ${gatewayLineId}`}
                checked={gatewayOnly.value}
                disabled={save.isPending}
                touchTarget
                onCheckedChange={(checked) => {
                  send({ gatewayOnly: checked });
                }}
              />
            )}
          />
        </InheritedField>
      </SettingsGroup>
      <form onSubmit={submit} noValidate>
        <SettingsGroup title="Providers" className="flex flex-col gap-4 py-4">
          <p className="m-0 text-secondary text-ink-2">
            Where the gateway sends the requests of agents that use a provider directly. Change it
            for a proxy or a regional endpoint; the agent&apos;s own API key is still used.
          </p>
          {PROVIDERS.map(({ field, key, label }) => {
            const current = settings[field];
            const origin = settingOrigin(key, current);
            return (
              <InheritedField
                key={field}
                source={serverDefault(current.defaultValue)}
                overridden={current.source !== 'default'}
                resetting={save.isPending}
                resetLabel={`Reset the ${label} address to the server default`}
                onReset={() => {
                  setErrors((found) => ({ ...found, [field]: undefined }));
                  setDrafts((all) => withoutDrafts(all, [field]));
                  send({ [field]: null });
                }}
              >
                <TextField
                  label={`${label} address`}
                  type="url"
                  inputMode="url"
                  spellCheck={false}
                  autoComplete="off"
                  value={addressOf(field)}
                  hint={origin}
                  error={errors[field] ?? null}
                  disabled={save.isPending}
                  onChange={(event) => {
                    const { value } = event.target;
                    setDrafts((all) => ({ ...all, [field]: value }));
                  }}
                />
              </InheritedField>
            );
          })}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              variant="primary"
              touchTarget
              disabled={save.isPending || changed.length === 0}
            >
              {save.isPending ? 'Saving…' : 'Save addresses'}
            </Button>
            {changed.length > 0 && !save.isPending && (
              <Button
                touchTarget
                onClick={() => {
                  setErrors({});
                  setDrafts({});
                }}
              >
                Cancel
              </Button>
            )}
          </div>
        </SettingsGroup>
      </form>
      {feedback !== null && (
        <p
          role={feedback.error ? 'alert' : 'status'}
          className={feedback.error ? 'm-0 text-red' : 'm-0 text-ink-2'}
        >
          {feedback.message}
        </p>
      )}
    </div>
  );
}
