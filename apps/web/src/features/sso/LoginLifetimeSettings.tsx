import { MAX_SIGN_IN_SESSION_HOURS, type SignInSettings } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { InheritedField } from '../../ui/InheritedField';
import { Select } from '../../ui/Select';
import { Spinner } from '../../ui/Spinner';
import { TextField } from '../../ui/TextField';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { serverDefault, settingOrigin } from '../model-routing/installation-setting';
import {
  type LifetimeUnit,
  lifetimeParts,
  lifetimeText,
  signInSettingsKey,
  signInSettingsQuery,
  updateSignInSettings,
} from './sign-in-settings';

const HOURS_PER: Record<LifetimeUnit, number> = { days: 24, hours: 1 };

/**
 * The "Stay signed in for" card of Settings, Sign-in: how long a login lasts
 * before its owner signs in again, with the server default it overrides.
 *
 * @returns The card, or its loading or error state.
 */
export function LoginLifetimeSettings() {
  const settings = useQuery(signInSettingsQuery());
  return (
    <SettingsGroup title="Stay signed in for" className="py-4">
      {settings.data !== undefined ? (
        <LoginLifetimeForm settings={settings.data} />
      ) : settings.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="m-0 text-ink-2">
            Could not load the sign-in settings: {errorMessage(settings.error)}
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
      ) : (
        <div className="flex justify-center py-4">
          <Spinner size={18} tone="idle" label="Loading the sign-in settings" />
        </div>
      )}
    </SettingsGroup>
  );
}

function LoginLifetimeForm({ settings }: { settings: SignInSettings }) {
  const queryClient = useQueryClient();
  const { sessionHours } = settings;
  const initial = lifetimeParts(sessionHours.value);
  const [amount, setAmount] = useState(initial.amount.toString());
  const [unit, setUnit] = useState<LifetimeUnit>(initial.unit);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: updateSignInSettings,
    onSuccess: (result) => {
      queryClient.setQueryData(signInSettingsKey, result);
      const parts = lifetimeParts(result.sessionHours.value);
      setAmount(parts.amount.toString());
      setUnit(parts.unit);
      setSaved(true);
    },
    onError: (failure) => {
      setError(errorMessage(failure));
    },
  });
  const hours = /^\d+$/.test(amount.trim()) ? Number(amount.trim()) * HOURS_PER[unit] : Number.NaN;
  const changed = hours !== sessionHours.value;
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setSaved(false);
    if (!Number.isInteger(hours) || hours < 1) {
      setError('Enter a whole number of at least 1.');
      return;
    }
    if (hours > MAX_SIGN_IN_SESSION_HOURS) {
      setError('A login can last one year at most (365 days).');
      return;
    }
    setError(null);
    save.mutate({ sessionHours: hours });
  };
  const origin = settingOrigin('signIn.sessionHours', sessionHours);

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <p className="m-0 text-secondary text-ink-2">
        How long people stay signed in, with a password or single sign-on, before they sign in
        again. A change applies to the next login; open sessions keep their expiry.
      </p>
      <InheritedField
        source={serverDefault(lifetimeText(sessionHours.defaultValue))}
        overridden={sessionHours.source !== 'default'}
        resetting={save.isPending}
        resetLabel="Reset the login lifetime to the server default"
        onReset={() => {
          setError(null);
          setSaved(false);
          save.mutate({ sessionHours: null });
        }}
      >
        <div className="flex flex-wrap items-end gap-2">
          <TextField
            label="Stay signed in for"
            hideLabel
            inputMode="numeric"
            className="w-28"
            value={amount}
            disabled={save.isPending}
            error={error}
            onChange={(event) => {
              setSaved(false);
              setAmount(event.target.value);
            }}
          />
          <Select
            aria-label="Unit"
            value={unit}
            disabled={save.isPending}
            onChange={(event) => {
              setSaved(false);
              setUnit(event.target.value as LifetimeUnit);
            }}
          >
            <option value="days">days</option>
            <option value="hours">hours</option>
          </Select>
        </div>
      </InheritedField>
      {origin !== undefined && <p className="m-0 text-secondary text-ink-3">{origin}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" touchTarget disabled={save.isPending || !changed}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
        {saved && (
          <span role="status" className="text-ink-2">
            Saved.
          </span>
        )}
      </div>
    </form>
  );
}
