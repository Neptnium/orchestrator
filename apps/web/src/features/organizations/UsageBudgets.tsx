import {
  type BudgetScope,
  type BudgetUsage,
  BudgetUsageSchema,
  budgetUsagePath,
  UpdateBudgetSchema,
} from '@app/protocol';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { FieldMessage } from '../project-settings/layout';
import { actionReason } from './access';
import type { OrganizationSettingsProps } from './OrganizationSettings';
import { initialUsageState, usageSearchFor } from './usage-model';
import { UsageReport } from './usage-report';

const scopes: { value: BudgetScope; label: string }[] = [
  { value: 'organization', label: 'Organization' },
  { value: 'project', label: 'Projects' },
  { value: 'member', label: 'Members' },
];

const fieldClass = 'min-h-9 rounded-md border border-line bg-surface px-2.5 text-ink';
const count = new Intl.NumberFormat();

/**
 * Displays consumption and manages limits for the selected organization.
 * @param props - Organization and caller's current role.
 * @returns The usage report, its CSV export and policy controls.
 */
export function UsageBudgets({ organization, actor }: OrganizationSettingsProps) {
  const [state, setState] = useState(() => initialUsageState());
  const [targetId, setTargetId] = useState(organization.id);
  const mayRead = actionReason(actor, 'budgets.read') === null;
  const mayManage = actionReason(actor, 'budgets.manage') === null;
  const path = budgetUsagePath(organization.id);
  const search = usageSearchFor(state);
  const query = useQuery({
    queryKey: ['organization-usage', organization.id, search],
    queryFn: ({ signal }) =>
      apiJson('GET', `${path}?${search}`, BudgetUsageSchema, undefined, signal),
    enabled: mayRead,
    placeholderData: keepPreviousData,
  });

  if (!mayRead)
    return <FieldMessage>Organization admins and owners can view usage and budgets.</FieldMessage>;

  const report = query.data;
  const target = report?.targets.find(
    ({ scope, id }) => scope === 'organization' && id === organization.id,
  );
  const selected = report?.targets.find(({ scope, id }) => `${scope}/${id}` === targetId) ?? target;

  return (
    <>
      <UsageReport
        state={state}
        onChange={setState}
        query={query}
        exportHref={`${path}/export?${search}`}
      />

      {mayManage && report !== undefined && selected !== undefined && (
        <section
          className="flex flex-col gap-3 border-t border-line pt-4"
          aria-labelledby="limits-heading"
        >
          <h3 id="limits-heading" className="m-0 text-[16px] font-semibold">
            Budgets and quotas
          </h3>
          <label className="flex max-w-md flex-col gap-1">
            Budget scope
            <select
              className={fieldClass}
              value={`${selected.scope}/${selected.id}`}
              onChange={(event) => {
                setTargetId(event.target.value);
              }}
            >
              {scopes.map(({ value, label }) => (
                <optgroup key={value} label={label}>
                  {report.targets
                    .filter(({ scope }) => scope === value)
                    .map(({ id, scope, label }) => (
                      <option key={id} value={`${scope}/${id}`}>
                        {label}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </label>
          <LimitsForm
            key={JSON.stringify([selected.scope, selected.id, selected.limits, report.rates])}
            path={path}
            organizationId={organization.id}
            target={selected}
            rates={report.rates}
          />
        </section>
      )}
    </>
  );
}

const fields = [
  { name: 'monthlyTokens', label: 'Monthly tokens', min: 1, step: 1 },
  { name: 'monthlyUsd', label: 'Monthly estimated USD', min: 0, step: 'any' },
  { name: 'softPercent', label: 'Warn at (%)', min: 1, max: 99, step: 1 },
  { name: 'concurrentSessions', label: 'Concurrent sessions', min: 0, step: 1 },
  { name: 'concurrentSandboxes', label: 'Concurrent sandboxes', min: 0, step: 1 },
] as const;

function LimitsForm({
  path,
  organizationId,
  target,
  rates,
}: {
  path: string;
  organizationId: string;
  target: BudgetUsage['targets'][number];
  rates: BudgetUsage['rates'];
}) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (form: FormData) => {
      const field = (name: string) => {
        const value = form.get(name);
        return typeof value === 'string' && value !== '' ? Number(value) : null;
      };
      const inputUsd = field('inputUsd');
      const outputUsd = field('outputUsd');
      const parsed = UpdateBudgetSchema.safeParse({
        ...Object.fromEntries(fields.map(({ name }) => [name, field(name)])),
        ...(target.scope === 'organization'
          ? {
              rates: inputUsd === null && outputUsd === null ? null : { inputUsd, outputUsd },
            }
          : {}),
      });
      if (!parsed.success)
        throw new Error('Enter valid limits and both USD rates, or leave both rates blank.');
      return apiVoid('PUT', `${path}/limits/${target.scope}/${target.id}`, parsed.data);
    },
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ['organization-usage', organizationId] }),
  });
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(new FormData(event.currentTarget));
      }}
    >
      <p className="m-0 text-ink-2">
        Blank fields use the applicable policy or leave usage unlimited. Monthly budgets reset at
        midnight UTC on the first day.
      </p>
      <p className="m-0 text-ink-2">
        {count.format(target.activeSessions)} active{' '}
        {target.activeSessions === 1 ? 'session' : 'sessions'} ·{' '}
        {count.format(target.activeSandboxes)} active{' '}
        {target.activeSandboxes === 1 ? 'sandbox' : 'sandboxes'}
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {fields
          .filter(({ name }) => target.scope !== 'project' || name !== 'concurrentSessions')
          .map(({ name, label, ...input }) => (
            <TextField
              key={name}
              label={label}
              type="number"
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
          </>
        )}
      </div>
      {target.scope === 'organization' && (
        <p className="m-0 text-ink-2">
          USD estimates use these rates across all models and reporting periods.
        </p>
      )}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={save.isPending}>
          Save limits
        </Button>
        {save.isSuccess && <span role="status">Saved</span>}
        {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
      </div>
    </form>
  );
}
