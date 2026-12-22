import {
  MAX_ALLOWED_HOST_RULES,
  NETWORK_SETTINGS_PATH,
  type NetworkSettings,
  NetworkSettingsSchema,
  type UpdateNetworkSettings,
} from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type SubmitEvent } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { InheritedField } from '../../ui/InheritedField';
import { Pill } from '../../ui/Pill';
import { SettingsRow } from '../../ui/SettingsRow';
import { Textarea } from '../../ui/Textarea';
import { Toggle } from '../../ui/Toggle';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { invalidRulesMessage, parseRulesText } from './rules-text';

/** The outcome of a save, shown next to its button. */
export interface SaveFeedback {
  /** True when the save failed. */
  error: boolean;
  /** What to tell. */
  message: string;
}

/** Query key of the network settings. */
export const networkSettingsKey = ['settings', 'network'] as const;

const DATE = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium' });

/**
 * The egress mode, read-only: a deployment choice.
 *
 * @param props - The mode.
 * @returns The settings group.
 */
export function EgressModeGroup({ mode }: { mode: NetworkSettings['egressMode'] }) {
  return (
    <SettingsGroup title="Egress mode">
      <SettingsRow
        label={mode === 'restricted' ? 'Restricted' : 'Open'}
        description={
          mode === 'restricted'
            ? 'Sandboxes reach only the allowed hosts, through the egress proxy. Set when the server is deployed.'
            : 'Sandboxes reach any host: the allowed hosts apply once the server is deployed in restricted mode.'
        }
        control={({ descriptionId }) => (
          <span aria-describedby={descriptionId}>
            <Pill>Set by deployment</Pill>
          </span>
        )}
      />
    </SettingsGroup>
  );
}

/**
 * Where the allowed hosts in effect come from, in one line.
 *
 * @param settings - The network settings.
 * @returns The line under the field.
 */
function SourceLine({ settings }: { settings: NetworkSettings }) {
  const variable = settings.legacyVariable;
  if (settings.source === 'environment') {
    return (
      <InheritedField
        overridden={false}
        source={{
          label: 'Server environment',
          value: variable,
          note: 'It decides until you save here',
        }}
      />
    );
  }
  if (settings.source === 'default') {
    return (
      <InheritedField
        overridden={false}
        source={{ label: 'Default', value: 'the built-in list alone', note: 'Nothing saved yet' }}
      />
    );
  }
  const when =
    settings.updatedAt === null ? '' : ` on ${DATE.format(new Date(settings.updatedAt))}`;
  return (
    <p className="m-0 text-secondary text-ink-3">
      {settings.source === 'imported'
        ? `Imported from ${variable}${when}. The variable is no longer read: change the hosts here.`
        : `Saved here${when}.`}
    </p>
  );
}

/**
 * The hosts restricted sandboxes may reach: the built-in list (on or off)
 * and the rules administrators add.
 *
 * @param props - The settings and whether the viewer may save.
 * @returns The settings group and its form.
 */
export function AllowedHostsForm({
  settings,
  canManage,
  feedback,
  onFeedback,
}: {
  settings: NetworkSettings;
  canManage: boolean;
  /** The outcome of the last save, kept by the parent: a save remounts the form. */
  feedback: SaveFeedback | null;
  /** Records the outcome of a save. */
  onFeedback: (feedback: SaveFeedback | null) => void;
}) {
  const queryClient = useQueryClient();
  const fieldId = useId();
  const [builtIn, setBuiltIn] = useState(settings.allowedHosts.builtIn);
  const [text, setText] = useState(settings.allowedHosts.rules.join('\n'));
  const parsed = parseRulesText(text);
  const problem =
    invalidRulesMessage(parsed.invalid) ??
    (parsed.rules.length > MAX_ALLOWED_HOST_RULES
      ? `At most ${String(MAX_ALLOWED_HOST_RULES)} rules: remove ${String(parsed.rules.length - MAX_ALLOWED_HOST_RULES)}.`
      : null);
  const changed =
    builtIn !== settings.allowedHosts.builtIn ||
    parsed.rules.join('\n') !== settings.allowedHosts.rules.join('\n');
  const save = useMutation({
    mutationFn: (body: UpdateNetworkSettings) =>
      apiJson('PUT', NETWORK_SETTINGS_PATH, NetworkSettingsSchema, body),
    onSuccess: (saved) => {
      queryClient.setQueryData(networkSettingsKey, saved);
      setText(saved.allowedHosts.rules.join('\n'));
      onFeedback({ error: false, message: 'Allowed hosts saved.' });
    },
    onError: (error) => {
      onFeedback({ error: true, message: errorMessage(error) });
    },
  });
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (problem !== null) return;
    onFeedback(null);
    save.mutate({ allowedHosts: { builtIn, rules: parsed.rules } });
  };
  const empty = !builtIn && parsed.rules.length === 0;
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-3" aria-label="Allowed hosts">
      <SettingsGroup title="Allowed hosts">
        <SettingsRow
          label="Built-in list"
          description={`Package registries, public git hosts and the model APIs: ${String(settings.builtInHosts.length)} hosts.`}
          control={({ labelId, descriptionId }) => (
            <Toggle
              checked={builtIn}
              onCheckedChange={setBuiltIn}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              disabled={!canManage || save.isPending}
              touchTarget
            />
          )}
        />
        <details className="border-b border-line py-2.5">
          <summary className="cursor-pointer text-secondary text-ink-2 mobile:flex mobile:min-h-10 mobile:items-center">
            Show the built-in hosts
          </summary>
          <ul className="m-0 mt-2 grid list-none gap-x-4 gap-y-1 p-0 font-mono text-meta text-ink-2 sm:grid-cols-2">
            {settings.builtInHosts.map((host) => (
              <li key={host} className="min-w-0 truncate" title={host}>
                {host}
              </li>
            ))}
          </ul>
        </details>
        <div className="flex flex-col gap-2 py-3">
          <Textarea
            id={fieldId}
            label="Hosts you add"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
            }}
            rows={Math.min(12, Math.max(4, parsed.rules.length + 1))}
            spellCheck={false}
            readOnly={!canManage}
            aria-invalid={problem !== null}
            aria-describedby={`${fieldId}-hint`}
            placeholder={'pkgs.example.com\n*.cdn.example.com\n10.0.0.5:3128'}
            className="[&_textarea]:font-mono"
          />
          <p id={`${fieldId}-hint`} className="m-0 text-secondary text-ink-3">
            One per line: a host name, *.domain or an IP address, with an optional :port. Without a
            port, 80 and 443. The configured git hosts and each session&rsquo;s repository are
            always allowed, and projects may add their own.
          </p>
          {problem !== null && (
            <p role="alert" className="m-0 text-secondary text-red">
              {problem}
            </p>
          )}
          {empty && (
            <p className="m-0 text-secondary text-caution">
              Restricted sandboxes will reach only the git hosts, their repository and the hosts
              their project adds.
            </p>
          )}
          <SourceLine settings={settings} />
        </div>
      </SettingsGroup>
      {canManage && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="primary"
            disabled={save.isPending || problem !== null || !changed}
          >
            {save.isPending ? 'Saving…' : 'Save allowed hosts'}
          </Button>
          {feedback !== null && (
            <p
              role={feedback.error ? 'alert' : 'status'}
              className={feedback.error ? 'm-0 text-red' : 'm-0 text-ink-2'}
            >
              {feedback.message}
            </p>
          )}
        </div>
      )}
    </form>
  );
}
