import {
  installationSettingDefinition,
  type InstallationDataSettingKey,
  type InstallationDataSettings,
  type InstallationDataUpdate,
} from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { InheritedField } from '../../ui/InheritedField';
import { TextField } from '../../ui/TextField';
import { FieldMessage } from '../project-settings/layout';
import { lifecycleApi } from './api';
import { fromFieldText, toFieldText } from './format';

/** Query key of the installation's data settings. */
export const INSTALLATION_DATA_QUERY_KEY = ['installation-data'] as const;

/** Prefix of the query keys of the account's and organizations' Data settings. */
export const DATA_LIFECYCLE_QUERY_KEY = ['data-lifecycle'] as const;

/** One installation setting as a field of the Data page. */
export interface InstallationFieldSpec {
  /** The setting. */
  key: InstallationDataSettingKey;
  /** Label, sentence case, without the unit. */
  label: string;
  /** Unit of the field ("MiB", "days"). */
  unit: string;
  /** How many of the setting's units make one of the field's (bytes per MiB). */
  scale: number;
  /** Writes a value of the setting for the inheritance line ("64 MiB"). */
  format: (value: number) => string;
}

/**
 * Installation settings of the data area as a form: one field per setting,
 * each with its built-in default under it and a reset back to it. Saves only
 * the fields that changed. Instance administrators only.
 *
 * @param props - The fields, the settings as read, whether they can be saved
 *   and the label of the save button.
 * @returns The fields and the save button.
 */
export function InstallationFields({
  fields,
  settings,
  canEdit,
  saveLabel,
}: {
  fields: readonly InstallationFieldSpec[];
  settings: InstallationDataSettings['settings'];
  canEdit: boolean;
  saveLabel: string;
}) {
  const id = useId();
  const client = useQueryClient();
  const [draft, setDraft] = useState<Partial<Record<InstallationDataSettingKey, string>>>({});
  const [invalid, setInvalid] = useState<InstallationDataSettingKey[]>([]);
  const save = useMutation({
    mutationFn: (update: InstallationDataUpdate) => lifecycleApi.updateInstallation(update),
    onSuccess: (next, update) => {
      client.setQueryData(INSTALLATION_DATA_QUERY_KEY, next);
      // The organization's periods show these defaults as inherited values.
      void client.invalidateQueries({ queryKey: DATA_LIFECYCLE_QUERY_KEY });
      setDraft((current) =>
        Object.fromEntries(Object.entries(current).filter(([key]) => !(key in update))),
      );
    },
  });

  const submit = () => {
    const update: InstallationDataUpdate = {};
    const wrong: InstallationDataSettingKey[] = [];
    for (const field of fields) {
      const text = draft[field.key];
      if (text === undefined) continue;
      const value = fromFieldText(text, field.scale);
      if (
        value === null ||
        !installationSettingDefinition(field.key).schema.safeParse(value).success
      )
        wrong.push(field.key);
      else update[field.key] = value;
    }
    setInvalid(wrong);
    if (wrong.length === 0) save.mutate(update);
  };

  return (
    <form
      noValidate
      className="flex flex-col items-start gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="grid w-full max-w-[640px] grid-cols-2 gap-x-4 gap-y-3 mobile:grid-cols-1">
        {fields.map((field) => {
          const setting = settings[field.key];
          const lineId = `${id}-${field.key}`;
          const variable = installationSettingDefinition(field.key).legacyVariable;
          const wrong = invalid.includes(field.key);
          return (
            <InheritedField
              key={field.key}
              id={lineId}
              source={{
                label: 'Built-in default',
                value: field.format(setting.defaultValue),
                ...(setting.source === 'imported' || setting.source === 'environment'
                  ? { note: `Imported from ${variable}` }
                  : {}),
              }}
              overridden={setting.source !== 'default'}
              resetting={save.isPending}
              resetLabel={`Reset ${field.label.toLowerCase()} to the built-in default`}
              {...(canEdit
                ? {
                    onReset: () => {
                      save.mutate({ [field.key]: null });
                    },
                  }
                : {})}
            >
              <TextField
                label={`${field.label} (${field.unit})`}
                className="mobile:[&_input]:h-10"
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                readOnly={!canEdit}
                id={`${lineId}-input`}
                aria-describedby={wrong ? `${lineId} ${lineId}-input-error` : lineId}
                value={draft[field.key] ?? toFieldText(setting.value, field.scale)}
                error={wrong ? 'Enter a value in the allowed range.' : null}
                onChange={(event) => {
                  setDraft({ ...draft, [field.key]: event.target.value });
                }}
              />
            </InheritedField>
          );
        })}
      </div>
      {canEdit && (
        <Button
          type="submit"
          variant="primary"
          touchTarget
          disabled={save.isPending || Object.keys(draft).length === 0}
        >
          {saveLabel}
        </Button>
      )}
      {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
      {save.isSuccess && (
        <p role="status" className="m-0 text-meta text-ink-3">
          Saved.
        </p>
      )}
    </form>
  );
}
