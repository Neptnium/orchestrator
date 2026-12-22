import type { DataRetention, DataSettings, InstallationDataSettings } from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { InheritedField, type InheritedSource } from '../../ui/InheritedField';
import { TextField } from '../../ui/TextField';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { FieldMessage } from '../project-settings/layout';
import { lifecycleApi } from './api';
import { formatDays, formatHours } from './format';
import { InstallationFields, type InstallationFieldSpec } from './InstallationFields';

type Defaults = NonNullable<DataSettings['retentionDefaults']>;

/** The organization's periods, in the order of the card. */
const PERIODS: readonly {
  field: keyof DataRetention;
  label: string;
  inherited: ((defaults: Defaults) => string) | null;
}[] = [
  { field: 'sessions', label: 'Session history', inherited: null },
  { field: 'artifacts', label: 'Files', inherited: null },
  { field: 'attachments', label: 'Attachments', inherited: (d) => formatHours(d.attachmentHours) },
  { field: 'audit', label: 'Audit log', inherited: (d) => formatDays(d.auditDays) },
  { field: 'usage', label: 'Usage', inherited: (d) => formatDays(d.usageDays) },
];

/** The installation's defaults of the periods that have one. */
const DEFAULT_FIELDS: readonly InstallationFieldSpec[] = [
  {
    key: 'data.attachmentRetentionHours',
    label: 'Attachments',
    unit: 'hours, 0 for no limit',
    scale: 1,
    format: formatHours,
  },
  {
    key: 'data.auditRetentionDays',
    label: 'Audit log',
    unit: 'days, 0 for no limit',
    scale: 1,
    format: formatDays,
  },
  { key: 'data.usageRetentionDays', label: 'Usage', unit: 'days', scale: 1, format: formatDays },
];

const DEFAULTS_ANCHOR = 'retention-defaults';

/** Phones: fields 40px tall, a touch target. */
const TOUCH_FIELD = 'mobile:[&_input]:h-10';

/**
 * The one Retention card of the Data page: how long the organization keeps
 * each kind of data. A period left empty uses the installation's default,
 * which the field shows under it; the instance administrator edits those
 * defaults in the same card.
 *
 * @param props - The organization, its periods, the installation's
 *   defaults, whether the caller may change the periods, the installation
 *   settings when the caller is the instance administrator, and the refresh
 *   of the page's data.
 * @returns The card.
 */
export function RetentionCard({
  id,
  policy,
  defaults,
  canManage,
  installation,
  canEditInstallation,
  refresh,
}: {
  id: string;
  policy: DataRetention;
  defaults: Defaults | undefined;
  canManage: boolean;
  installation: InstallationDataSettings['settings'] | null;
  canEditInstallation: boolean;
  refresh: () => Promise<void>;
}) {
  const fieldId = useId();
  const [draft, setDraft] = useState<Partial<Record<keyof DataRetention, string>>>({});
  const [invalid, setInvalid] = useState<(keyof DataRetention)[]>([]);
  const save = useMutation({
    mutationFn: ({ next }: { next: DataRetention; saved: (keyof DataRetention)[] }) =>
      lifecycleApi.retention(id, next),
    onSuccess: async (_, { saved }) => {
      await refresh();
      setDraft((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([field]) => !saved.includes(field as keyof DataRetention),
          ),
        ),
      );
    },
  });

  const submit = () => {
    const next = { ...policy };
    const wrong: (keyof DataRetention)[] = [];
    for (const { field } of PERIODS) {
      const text = draft[field];
      if (text === undefined) continue;
      if (text.trim() === '') {
        next[field] = null;
        continue;
      }
      const value = Number(text);
      if (!Number.isInteger(value) || value < 1 || value > 36_500) wrong.push(field);
      else next[field] = value;
    }
    setInvalid(wrong);
    if (wrong.length === 0) {
      save.mutate({ next, saved: Object.keys(draft) as (keyof DataRetention)[] });
    }
  };

  const source = (inherited: string | undefined): InheritedSource => ({
    label: 'Installation default',
    ...(inherited === undefined ? {} : { value: inherited }),
    ...(installation !== null
      ? { link: { href: `#${DEFAULTS_ANCHOR}`, label: 'Installation defaults' } }
      : { note: 'Set by the instance administrator' }),
  });

  return (
    <SettingsGroup title="Retention" className="flex flex-col gap-4 py-4">
      <p className="m-0 text-ink-2">
        An empty period uses the installation default. Session history goes as a whole once a
        session has ended; an attachment stays while a session uses it.
      </p>
      <form
        noValidate
        className="flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="grid w-full max-w-[640px] grid-cols-2 gap-x-4 gap-y-3 mobile:grid-cols-1">
          {PERIODS.map(({ field, label, inherited }) => {
            const text = draft[field] ?? policy[field]?.toString() ?? '';
            const lineId = `${fieldId}-${field}`;
            const wrong = invalid.includes(field);
            return (
              <InheritedField
                key={field}
                id={lineId}
                source={
                  inherited === null
                    ? { label: 'Installation default', value: 'no limit' }
                    : source(defaults === undefined ? undefined : inherited(defaults))
                }
                overridden={text !== ''}
                resetting={save.isPending}
                resetLabel={`Reset ${label.toLowerCase()} retention to the installation default`}
                {...(canManage
                  ? {
                      onReset: () => {
                        save.mutate({ next: { ...policy, [field]: null }, saved: [field] });
                      },
                    }
                  : {})}
              >
                <TextField
                  label={`${label} (days)`}
                  className={TOUCH_FIELD}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={36_500}
                  readOnly={!canManage}
                  placeholder="Installation default"
                  id={`${lineId}-input`}
                  aria-describedby={wrong ? `${lineId} ${lineId}-input-error` : lineId}
                  error={wrong ? 'Enter whole days, from 1 to 36500.' : null}
                  value={text}
                  onChange={(event) => {
                    setDraft({ ...draft, [field]: event.target.value });
                  }}
                />
              </InheritedField>
            );
          })}
        </div>
        {canManage && (
          <Button
            type="submit"
            variant="primary"
            touchTarget
            disabled={save.isPending || Object.keys(draft).length === 0}
          >
            Save retention
          </Button>
        )}
        {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
        {save.isSuccess && (
          <p role="status" className="m-0 text-meta text-ink-3">
            Retention saved.
          </p>
        )}
      </form>
      {installation !== null && (
        <section
          id={DEFAULTS_ANCHOR}
          aria-labelledby={`${DEFAULTS_ANCHOR}-title`}
          className="flex scroll-mt-4 flex-col gap-3 border-t border-line pt-4"
        >
          <div className="flex flex-col gap-1">
            <h4 id={`${DEFAULTS_ANCHOR}-title`} className="m-0 text-ui font-semibold text-ink">
              Installation defaults
            </h4>
            <p className="m-0 text-ink-2">
              Every organization that leaves a period empty uses these.
            </p>
          </div>
          <InstallationFields
            fields={DEFAULT_FIELDS}
            settings={installation}
            canEdit={canEditInstallation}
            saveLabel="Save defaults"
          />
        </section>
      )}
    </SettingsGroup>
  );
}
