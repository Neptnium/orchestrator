import {
  type AgentDriverId,
  type ModelGatewayApi,
  isAgentAccountAgent,
  modelProvider,
  usesModelProvider,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Menu } from '../../ui/Menu';
import { meQuery } from '../auth/queries';
import { accountOptionsQuery } from './queries';

const sourceLabels = {
  personal: 'Personal',
  shared: 'Shared with you',
  organization: 'Organization',
};

/** Account picker controls. */
export interface AccountPickerProps {
  driver: AgentDriverId;
  model?: string | null;
  organizationId?: string | null | undefined;
  value?: string | null | undefined;
  onChange: (value: string | undefined) => void;
  disabled?: boolean;
  apiOnly?: boolean;
  modelGatewayApi?: ModelGatewayApi | null | undefined;
  label?: string;
}

/**
 * Selects a credential for the chosen agent, preselecting the user's default.
 * @param props - Agent, selection and change handler.
 * @returns A picker when the agent has usable accounts.
 */
export function AccountPicker({
  driver,
  model,
  organizationId,
  value,
  onChange,
  disabled = false,
  apiOnly = false,
  modelGatewayApi,
  label = 'Account',
}: AccountPickerProps) {
  const { data: user } = useQuery(meQuery());
  const scope =
    organizationId ?? (user === undefined ? undefined : (user.currentOrganization?.id ?? null));
  const { data } = useQuery(accountOptionsQuery(isAgentAccountAgent(driver) ? scope : undefined));
  const usable =
    data?.accounts.filter(
      (account) =>
        account.agent === driver &&
        account.status === 'ready' &&
        (!apiOnly || account.kind === 'api_key'),
    ) ?? [];
  const provider = usesModelProvider(driver)
    ? (modelGatewayApi ??
      modelProvider(model) ??
      (apiOnly ? usable.find((account) => account.id === value)?.provider : null))
    : null;
  const options = usable.filter((account) => provider == null || account.provider === provider);
  if (options.length === 0) return null;
  const defaultAccount = options.find((account) => account.isDefault);
  const selected =
    options.find((account) => account.id === value) ??
    (value === undefined ? defaultAccount : undefined);
  const items = options.map((account) => ({
    value: account.id,
    label: account.isDefault ? `${account.label} (default)` : account.label,
    description: [sourceLabels[account.source], account.provider].filter(Boolean).join(' · '),
  }));
  if (!apiOnly && defaultAccount === undefined) {
    items.unshift({ value: '', label: 'Use server default', description: 'Agent settings' });
  }
  return (
    <Menu
      label={label}
      value={selected?.id ?? ''}
      items={items}
      onSelect={(id) => {
        onChange(id === '' ? undefined : id);
      }}
      renderTrigger={(props) => (
        <DropdownTrigger {...props} aria-label={label} disabled={disabled}>
          {selected?.label ?? (value ? 'Account unavailable' : label)}
        </DropdownTrigger>
      )}
    />
  );
}
