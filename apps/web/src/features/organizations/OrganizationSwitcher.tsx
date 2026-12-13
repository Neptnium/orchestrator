import { MAX_ORGANIZATION_NAME_LENGTH, type Me } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { useShellLayout } from '../../shell/layout';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { TextField } from '../../ui/TextField';
import { authKeys, meQuery } from '../auth/queries';
import { FieldMessage } from '../project-settings/layout';
import { actionReason, organizationActor, organizationKeys, organizationsQuery } from './access';
import { organizationErrorText, organizationsApi } from './api';
import { OrganizationSelect } from './fields';

/**
 * Current organization, membership switcher, settings entry and instance-admin creation.
 *
 * @returns The switcher or null on servers without organizations.
 */
export function OrganizationSwitcher() {
  const { data: me } = useQuery(meQuery());
  if (me?.currentOrganization === undefined) return null;
  return <OrganizationControls me={me} />;
}

function OrganizationControls({ me }: { me: Me }) {
  const mine = useQuery(organizationsQuery());
  const client = useQueryClient();
  const navigate = useNavigate();
  const { isMobile, setDrawerOpen } = useShellLayout();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const nameInput = useRef<HTMLInputElement>(null);
  const current = me.currentOrganization;
  const select = useMutation({
    mutationFn: organizationsApi.select,
    onSuccess: async (account) => {
      client.setQueryData(authKeys.me, account);
      if (isMobile) setDrawerOpen(false);
      await navigate({ to: '/', replace: true });
    },
  });
  const create = useMutation({
    mutationFn: organizationsApi.create,
    onSuccess: (organization) => {
      void client.invalidateQueries({ queryKey: organizationKeys.list });
      setCreating(false);
      select.mutate(organization.id);
    },
  });

  return (
    <section aria-label="Organization" className="flex flex-col gap-2">
      <OrganizationSelect
        label="Current organization"
        value={current?.id ?? ''}
        disabled={select.isPending || mine.data === undefined}
        onChange={(event) => {
          select.mutate(event.target.value);
        }}
      >
        {current == null && (
          <option value="" disabled>
            No organization selected
          </option>
        )}
        {current != null && !mine.data?.some(({ id }) => id === current.id) && (
          <option value={current.id}>{current.name}</option>
        )}
        {mine.data?.map(({ id, name: organizationName }) => (
          <option key={id} value={id}>
            {organizationName}
          </option>
        ))}
      </OrganizationSelect>
      {mine.isError && <FieldMessage>{organizationErrorText(mine.error)}</FieldMessage>}
      {select.isError && <FieldMessage>{organizationErrorText(select.error)}</FieldMessage>}
      {current != null && (
        <Link
          to="/settings/organization"
          className="hov rounded-nav px-2.5 py-2 text-ink-2 no-underline"
          onClick={() => {
            if (isMobile) setDrawerOpen(false);
          }}
        >
          Organization settings
        </Link>
      )}
      {actionReason(organizationActor(me, null), 'organization.create') === null && (
        <Button
          className="justify-start"
          touchTarget
          onClick={() => {
            create.reset();
            setName('');
            setCreating(true);
          }}
        >
          Create organization
        </Button>
      )}
      <Modal
        open={creating}
        title="Create organization"
        initialFocusRef={nameInput}
        dismissible={!create.isPending}
        className="max-w-[440px]"
        onClose={() => {
          setCreating(false);
        }}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) create.mutate({ name: name.trim() });
          }}
        >
          <TextField
            label="Name"
            ref={nameInput}
            value={name}
            required
            maxLength={MAX_ORGANIZATION_NAME_LENGTH}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          {create.isError && <FieldMessage>{organizationErrorText(create.error)}</FieldMessage>}
          <Button
            type="submit"
            variant="primary"
            touchTarget
            disabled={!name.trim() || create.isPending}
            className="self-end"
          >
            {create.isPending ? 'Creating…' : 'Create'}
          </Button>
        </form>
      </Modal>
    </section>
  );
}
