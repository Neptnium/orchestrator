import {
  type BudgetRates,
  type BudgetTarget,
  budgetUsagePath,
  UpdateBudgetSchema,
} from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { formatCount, formatUsd } from './model';

const fields = [
  { name: 'dailyTokens', label: 'Tokens a day', min: 1, step: 1 },
  { name: 'dailyUsd', label: 'Estimated USD a day', min: 0, step: 'any' },
  { name: 'monthlyTokens', label: 'Tokens a month', min: 1, step: 1 },
  { name: 'monthlyUsd', label: 'Estimated USD a month', min: 0, step: 'any' },
  { name: 'softPercent', label: 'Warn at (%)', min: 1, max: 99, step: 1 },
  { name: 'concurrentSessions', label: 'Concurrent sessions', min: 0, step: 1 },
  { name: 'concurrentSandboxes', label: 'Concurrent sandboxes', min: 0, step: 1 },
] as const;

/**
 * Builds the query key prefix of every usage query of an organization.
 * @param organizationId - Organization.
 * @returns The prefix, invalidated after a limit changes.
 */
export const usageQueryKey = (organizationId: string) => ['organization-usage', organizationId];

const fieldClass =
  'min-h-9 rounded-control border border-line bg-surface px-2.5 text-ink mobile:min-h-10';

/**
 * Lists the time zones the browser knows, UTC first.
 * @returns IANA names.
 */
function timeZones(): string[] {
  const known =
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return ['UTC', ...known.filter((zone) => zone !== 'UTC')];
}

/** Props of {@link LimitsEditor}. */
export interface LimitsEditorProps {
  organizationId: string;
  target: BudgetTarget;
  rates: BudgetRates | null;
  /** Report time zone, edited with the organization's settings. */
  timeZone: string;
  /** Called after a successful save (closes the dialog). */
  onSaved?: () => void;
  /** Called by the secondary Cancel button, shown when set. */
  onCancel?: () => void;
}

/**
 * Edits one scope's limits; the organization scope also edits the USD rates
 * and the report time zone.
 *
 * @remarks
 * Every save replaces the scope's settings and is audited by the server.
 * Blank fields remove the limit. Daily and monthly windows are UTC.
 *
 * @param props - Target, current rates and save callbacks.
 * @returns The form.
 */
export function LimitsEditor({
  organizationId,
  target,
  rates,
  timeZone,
  onSaved,
  onCancel,
}: LimitsEditorProps) {
  const queryClient = useQueryClient();
  const zones = useMemo(() => (target.scope === 'organization' ? timeZones() : []), [target.scope]);
  const save = useMutation({
    mutationFn: (form: FormData) => {
      const field = (name: string) => {
        const value = form.get(name);
        return typeof value === 'string' && value !== '' ? Number(value) : null;
      };
      const inputUsd = field('inputUsd');
      const outputUsd = field('outputUsd');
      const zone = form.get('timeZone');
      const parsed = UpdateBudgetSchema.safeParse({
        ...Object.fromEntries(fields.map(({ name }) => [name, field(name)])),
        softPercent: field('softPercent') ?? 80,
        ...(target.scope === 'organization'
          ? {
              rates: inputUsd === null && outputUsd === null ? null : { inputUsd, outputUsd },
              ...(typeof zone === 'string' && zone !== '' ? { timeZone: zone } : {}),
            }
          : {}),
      });
      if (!parsed.success)
        throw new Error('Enter valid limits and both USD rates, or leave both rates blank.');
      return apiVoid(
        'PUT',
        `${budgetUsagePath(organizationId)}/limits/${target.scope}/${target.id}`,
        parsed.data,
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: usageQueryKey(organizationId) });
      onSaved?.();
    },
  });
  const shown = fields.filter(
    ({ name }) =>
      !(target.scope === 'agent_account' && name.startsWith('concurrent')) &&
      !(target.scope === 'project' && name === 'concurrentSessions'),
  );
  const windows = target.windows;
  return (
    <form
      aria-label={`Limits of ${target.label}`}
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(new FormData(event.currentTarget));
      }}
    >
      {windows !== null && (
        <p className="m-0 text-secondary text-ink-2">
          Today {formatCount(windows.dayTokens)} tokens
          {windows.dayUsd === null ? '' : ` · ${formatUsd(windows.dayUsd)}`} · this month{' '}
          {formatCount(windows.monthTokens)} tokens
          {windows.monthUsd === null ? '' : ` · ${formatUsd(windows.monthUsd)}`}
        </p>
      )}
      {target.scope !== 'agent_account' && (
        <p className="m-0 text-secondary text-ink-2">
          {formatCount(target.activeSessions)} active{' '}
          {target.activeSessions === 1 ? 'session' : 'sessions'} ·{' '}
          {formatCount(target.activeSandboxes)} active{' '}
          {target.activeSandboxes === 1 ? 'sandbox' : 'sandboxes'}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {shown.map(({ name, label, ...input }) => (
          <TextField
            key={name}
            label={label}
            type="number"
            inputMode="decimal"
            name={name}
            defaultValue={target.limits[name] ?? ''}
            required={name === 'softPercent'}
            {...input}
          />
        ))}
        {target.scope === 'organization' && (
          <>
            <TextField
              label="USD per million input tokens"
              type="number"
              name="inputUsd"
              min={0}
              step="any"
              defaultValue={rates?.inputUsd ?? ''}
            />
            <TextField
              label="USD per million output tokens"
              type="number"
              name="outputUsd"
              min={0}
              step="any"
              defaultValue={rates?.outputUsd ?? ''}
            />
            <label className="flex flex-col gap-1 text-secondary text-ink-2">
              Report time zone
              <select name="timeZone" defaultValue={timeZone} className={fieldClass}>
                {zones.map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
      </div>
      <p className="m-0 text-meta text-ink-3">
        Blank fields remove the limit. Daily limits reset at midnight UTC, monthly limits on the
        first day of the month. A turn is refused once a limit is reached; members are warned at the
        threshold.
        {target.scope === 'organization' &&
          ' USD estimates use these rates across all models. The time zone sets the report periods.'}
      </p>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {save.isError && (
          <p role="alert" className="m-0 mr-auto text-secondary text-red">
            {errorMessage(save.error)}
          </p>
        )}
        {save.isSuccess && onSaved === undefined && (
          <span role="status" className="mr-auto text-secondary text-ink-2">
            Saved
          </span>
        )}
        {onCancel !== undefined && (
          <Button type="button" variant="secondary" onClick={onCancel} className="mobile:min-h-10">
            Cancel
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          disabled={save.isPending}
          className="mobile:min-h-10"
        >
          Save limits
        </Button>
      </div>
    </form>
  );
}
