import {
  DATA_DELETION_GRACE_DAYS,
  type DataExport,
  type DataRetention,
  type DataSettings,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { useOrganizationAccess } from '../organizations/access';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { lifecycleApi } from './api';

const LABELS = {
  sessions: 'Session history',
  attachments: 'Attachments',
  artifacts: 'Artifacts',
  audit: 'Audit log',
  usage: 'Usage records',
} satisfies Record<keyof DataRetention, string>;

const FIELDS = Object.keys(LABELS) as (keyof DataRetention)[];
const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const statusLabels = {
  pending: 'Preparing',
  ready: 'Ready to download',
  downloaded: 'Downloaded',
  expired: 'Expired',
  failed: 'Export failed',
} satisfies Record<DataExport['status'], string>;

function formatDate(value: string) {
  return DATE_FORMAT.format(new Date(value));
}

/**
 * Data settings for the account or the currently selected organization.
 * @param props - Whether this is the organization's Data page.
 * @returns Settings navigation and lifecycle controls.
 */
export function DataPage({ organization }: { organization: boolean }) {
  const { data: me } = useQuery(meQuery());
  const current = me?.currentOrganization;
  const access = useOrganizationAccess(undefined);
  const canRead = !organization || access('organization.data.read') === null;
  const canExport = !organization || access('organization.data.manage') === null;
  const id = organization ? (current?.id ?? null) : null;

  return (
    <InstanceSettingsLayout
      title="Data"
      description={organization ? current?.name : 'Your account'}
    >
      {organization && id === null ? (
        <FieldMessage tone="note">Select an organization in the sidebar.</FieldMessage>
      ) : !canRead ? (
        <FieldMessage tone="note">An organization owner can manage these settings.</FieldMessage>
      ) : (
        <Settings
          key={id ?? 'account'}
          id={id}
          canExport={canExport}
          subject={organization ? 'organization' : 'account'}
        />
      )}
    </InstanceSettingsLayout>
  );
}

function Settings({
  id,
  canExport,
  subject,
}: {
  id: string | null;
  canExport: boolean;
  subject: string;
}) {
  const client = useQueryClient();
  const key = ['data-lifecycle', id] as const;
  const settings = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => lifecycleApi.settings(id, signal),
    refetchInterval: (query) =>
      query.state.data?.exports.some(({ status }) => status === 'pending' || status === 'ready')
        ? 3000
        : false,
  });
  const refresh = () => client.invalidateQueries({ queryKey: key });

  if (settings.isError) return <FieldMessage>{errorMessage(settings.error)}</FieldMessage>;
  if (settings.data === undefined) return <p role="status">Loading data settings…</p>;
  const data = settings.data;
  return (
    <div className="flex flex-col gap-6">
      {id !== null && canExport && data.retention !== null && (
        <RetentionForm
          id={id}
          policy={data.retention}
          max={data.auditMaximumDays}
          refresh={refresh}
        />
      )}
      {canExport && <Exports id={id} exports={data.exports} refresh={refresh} />}
      <Deletion id={id} subject={subject} deadline={data.deleteAt} refresh={refresh} />
    </div>
  );
}

type Refresh = () => Promise<void>;

function RetentionForm({
  id,
  policy,
  max,
  refresh,
}: {
  id: string;
  policy: DataRetention;
  max: number | null;
  refresh: Refresh;
}) {
  const [draft, setDraft] = useState<Partial<Record<keyof DataRetention, string>>>({});
  const save = useMutation({
    mutationFn: (next: DataRetention) => lifecycleApi.retention(id, next),
    onSuccess: async () => {
      await refresh();
      setDraft({});
    },
  });
  return (
    <section className="flex flex-col gap-3 border-b border-line pb-5">
      <h3 className="m-0 text-[15px] font-semibold">Retention</h3>
      <p className="m-0 text-ink-2">
        Leave a field blank to inherit the instance policy. Session history is removed as a whole
        after a session ends. Attachments stay available while a session references them.
      </p>
      <form
        className="flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const next = { ...policy };
          for (const field of FIELDS) {
            const value = draft[field];
            if (value !== undefined) next[field] = value === '' ? null : Number(value);
          }
          save.mutate(next);
        }}
      >
        <div className="grid w-full max-w-[500px] grid-cols-2 gap-3 mobile:grid-cols-1">
          {FIELDS.map((field) => (
            <TextField
              key={field}
              label={`${LABELS[field]} (days)`}
              type="number"
              min={1}
              max={field === 'audit' ? (max ?? 36500) : 36500}
              placeholder="Inherit instance policy"
              value={draft[field] ?? policy[field] ?? ''}
              onChange={(event) => {
                setDraft({ ...draft, [field]: event.target.value });
              }}
              hint={
                field === 'audit' && max !== null ? `Instance maximum of ${max} days` : undefined
              }
            />
          ))}
        </div>
        <Button
          type="submit"
          variant="primary"
          touchTarget
          disabled={save.isPending || Object.keys(draft).length === 0}
        >
          Save retention
        </Button>
        {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
        {save.isSuccess && (
          <p role="status" className="m-0 text-meta text-ink-3">
            Retention saved.
          </p>
        )}
      </form>
    </section>
  );
}

function Exports({
  id,
  exports,
  refresh,
}: {
  id: string | null;
  exports: DataSettings['exports'];
  refresh: Refresh;
}) {
  const request = useMutation({ mutationFn: () => lifecycleApi.request(id), onSuccess: refresh });
  return (
    <section className="flex flex-col items-start gap-3 border-b border-line pb-5">
      <h3 className="m-0 text-[15px] font-semibold">Export data</h3>
      <p className="m-0 text-ink-2">
        Prepare a compressed archive of your available data. Each archive can be downloaded once.
      </p>
      <Button
        touchTarget
        onClick={() => {
          request.mutate();
        }}
        disabled={
          request.isPending ||
          exports.some(({ status }) => status === 'pending' || status === 'ready')
        }
      >
        Request export
      </Button>
      {request.isError && <FieldMessage>{errorMessage(request.error)}</FieldMessage>}
      {exports.length > 0 && (
        <ul className="m-0 flex w-full flex-col gap-3 p-0">
          {exports.map((entry) => (
            <ExportRow key={entry.id} organization={id} entry={entry} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ExportRow({ organization, entry }: { organization: string | null; entry: DataExport }) {
  const link = useMutation({ mutationFn: () => lifecycleApi.link(organization, entry.id) });
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line p-3">
      <div>
        <p className="m-0 font-medium">{statusLabels[entry.status]}</p>
        <p className="m-0 text-meta text-ink-3">{formatDate(entry.createdAt)}</p>
      </div>
      {entry.status === 'ready' &&
        (link.data === undefined ? (
          <Button
            touchTarget
            onClick={() => {
              link.mutate();
            }}
            disabled={link.isPending}
          >
            Get download link
          </Button>
        ) : (
          <div className="flex flex-col items-start gap-1">
            <a href={link.data.url} download rel="noreferrer" className="text-ui font-medium">
              Download archive
            </a>
            <span className="text-meta text-ink-3">
              Link expires {formatDate(link.data.expiresAt)}
            </span>
            <Button
              onClick={() => {
                link.mutate();
              }}
              disabled={link.isPending}
            >
              Refresh link
            </Button>
          </div>
        ))}
      {link.isError && <FieldMessage>{errorMessage(link.error)}</FieldMessage>}
    </li>
  );
}

function Deletion({
  id,
  subject,
  deadline,
  refresh,
}: {
  id: string | null;
  subject: string;
  deadline: string | null;
  refresh: Refresh;
}) {
  const [confirm, setConfirm] = useState(false);
  const schedule = useMutation({
    mutationFn: () => lifecycleApi.schedule(id),
    onSuccess: async () => {
      await refresh();
      setConfirm(false);
    },
  });
  const cancel = useMutation({ mutationFn: () => lifecycleApi.cancel(id), onSuccess: refresh });
  return (
    <section className="flex flex-col items-start gap-3">
      <h3 className="m-0 text-[15px] font-semibold">Delete {subject}</h3>
      {deadline === null ? (
        <>
          <p className="m-0 text-ink-2">
            Deletion can be cancelled for {DATA_DELETION_GRACE_DAYS} days.
          </p>
          <Button
            touchTarget
            className="text-red"
            onClick={() => {
              schedule.reset();
              setConfirm(true);
            }}
          >
            Schedule deletion
          </Button>
        </>
      ) : (
        <>
          <p role="status" className="m-0 text-ink-2">
            Deletion scheduled for {formatDate(deadline)}.
          </p>
          <Button
            touchTarget
            onClick={() => {
              cancel.mutate();
            }}
            disabled={cancel.isPending}
          >
            Cancel deletion
          </Button>
        </>
      )}
      {cancel.isError && <FieldMessage>{errorMessage(cancel.error)}</FieldMessage>}
      <ConfirmDialog
        open={confirm}
        destructive
        title={`Schedule deletion of this ${subject}?`}
        description={
          id === null
            ? 'Your account, sessions, and credentials will be removed when the grace period ends.'
            : 'This organization and its projects, sessions, and integrations will be removed when the grace period ends.'
        }
        confirmLabel="Schedule deletion"
        pending={schedule.isPending}
        error={schedule.error}
        onConfirm={() => {
          schedule.mutate();
        }}
        onClose={() => {
          setConfirm(false);
        }}
      />
    </section>
  );
}
