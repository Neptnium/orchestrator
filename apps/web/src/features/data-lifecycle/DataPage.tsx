import { DATA_DELETION_GRACE_DAYS, type DataExport, type DataSettings } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { meQuery } from '../auth/queries';
import { SettingsRow } from '../../ui/SettingsRow';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { actionReason, organizationActor, useOrganizationAccess } from '../organizations/access';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { lifecycleApi } from './api';
import { formatSize, GIB, MIB } from './format';
import {
  DATA_LIFECYCLE_QUERY_KEY,
  INSTALLATION_DATA_QUERY_KEY,
  InstallationFields,
  type InstallationFieldSpec,
} from './InstallationFields';
import { PublicLinksCard } from './PublicLinksCard';
import { RetentionCard } from './RetentionCard';

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const statusLabels = {
  pending: 'Preparing',
  ready: 'Ready to download',
  downloaded: 'Downloaded',
  expired: 'Expired',
  failed: 'Export failed',
} satisfies Record<DataExport['status'], string>;

/** The four storage limits of the installation. */
const LIMIT_FIELDS: readonly InstallationFieldSpec[] = [
  {
    key: 'data.sessionHistoryBytes',
    label: 'History per session',
    unit: 'MiB',
    scale: MIB,
    format: formatSize,
  },
  {
    key: 'data.sessionFileBytes',
    label: 'Files per session',
    unit: 'MiB',
    scale: MIB,
    format: formatSize,
  },
  { key: 'data.fileStoreBytes', label: 'All files', unit: 'GiB', scale: GIB, format: formatSize },
  {
    key: 'data.attachmentBytesPerUser',
    label: 'Attachments per person',
    unit: 'GiB',
    scale: GIB,
    format: formatSize,
  },
];

function formatDate(value: string) {
  return DATE_FORMAT.format(new Date(value));
}

/**
 * Data settings for the account or the currently selected organization. The
 * organization's page holds one Retention card (the organization's periods,
 * and for the instance administrator the installation's defaults), the
 * installation's storage limits for the instance administrator, exports, and
 * the organization's public links rule.
 * @param props - Whether this is the organization's Data page.
 * @returns Settings navigation and lifecycle controls.
 */
export function DataPage({ organization }: { organization: boolean }) {
  const { data: me } = useQuery(meQuery());
  const current = me?.currentOrganization;
  const access = useOrganizationAccess(undefined);
  const instance = organizationActor(me, null);
  const canRead = !organization || access('organization.data.read') === null;
  const canManage = !organization || access('organization.data.manage') === null;
  const instanceAdmin = organization && actionReason(instance, 'instance.policies.read') === null;
  const canEditInstallation =
    instanceAdmin && actionReason(instance, 'instance.policies.manage') === null;
  const id = organization ? (current?.id ?? null) : null;

  return (
    <InstanceSettingsLayout
      title="Data"
      description={organization ? current?.name : 'Your account'}
    >
      {organization && id === null && !instanceAdmin ? null : (
        <div className="flex flex-col gap-6">
          {!canRead && !instanceAdmin ? (
            <FieldMessage tone="note">
              An organization owner can manage these settings.
            </FieldMessage>
          ) : (
            <Settings
              key={id ?? 'account'}
              id={id}
              organization={organization}
              canRead={canRead}
              canManage={canManage}
              instanceAdmin={instanceAdmin}
              canEditInstallation={canEditInstallation}
            />
          )}
          {/* Outside the data settings' loading and error states: it reads the
              policy on its own. An administrator sees it too, as on Policies. */}
          {organization && id !== null && <PublicLinksCard />}
        </div>
      )}
    </InstanceSettingsLayout>
  );
}

function Settings({
  id,
  organization,
  canRead,
  canManage,
  instanceAdmin,
  canEditInstallation,
}: {
  id: string | null;
  organization: boolean;
  canRead: boolean;
  canManage: boolean;
  instanceAdmin: boolean;
  canEditInstallation: boolean;
}) {
  const client = useQueryClient();
  const key = [...DATA_LIFECYCLE_QUERY_KEY, id] as const;
  const readsScope = canRead && (!organization || id !== null);
  const settings = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => lifecycleApi.settings(id, signal),
    enabled: readsScope,
    refetchInterval: (query) =>
      query.state.data?.exports.some(({ status }) => status === 'pending' || status === 'ready')
        ? 3000
        : false,
  });
  const installation = useQuery({
    queryKey: INSTALLATION_DATA_QUERY_KEY,
    queryFn: ({ signal }) => lifecycleApi.installation(signal),
    enabled: instanceAdmin,
  });
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      ...(instanceAdmin
        ? [client.invalidateQueries({ queryKey: INSTALLATION_DATA_QUERY_KEY })]
        : []),
    ]);
  };

  if (readsScope && settings.isError) {
    return <FieldMessage>{errorMessage(settings.error)}</FieldMessage>;
  }
  if ((readsScope && settings.data === undefined) || (instanceAdmin && installation.isPending)) {
    return <p role="status">Loading data settings…</p>;
  }
  const data = settings.data;
  const installed = installation.data?.settings ?? null;
  return (
    <div className="flex flex-col gap-6">
      {instanceAdmin && installation.isError && (
        <FieldMessage>{errorMessage(installation.error)}</FieldMessage>
      )}
      {id !== null && data !== undefined && data.retention !== null && (
        <RetentionCard
          id={id}
          policy={data.retention}
          defaults={data.retentionDefaults}
          canManage={canManage}
          installation={installed}
          canEditInstallation={canEditInstallation}
          refresh={refresh}
        />
      )}
      {installed !== null && (
        <SettingsGroup title="Storage limits" className="flex flex-col gap-4 py-4">
          <p className="m-0 text-ink-2">
            Limits for the whole installation. A session that reaches its history limit stops.
          </p>
          <InstallationFields
            fields={LIMIT_FIELDS}
            settings={installed}
            canEdit={canEditInstallation}
            saveLabel="Save limits"
          />
        </SettingsGroup>
      )}
      {canManage && data !== undefined && (
        <Exports id={id} exports={data.exports} refresh={refresh} />
      )}
      {id === null && data !== undefined && <Deletion deadline={data.deleteAt} refresh={refresh} />}
    </div>
  );
}

type Refresh = () => Promise<void>;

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
    <SettingsGroup title="Exports">
      <SettingsRow
        label="Export data"
        description="Prepare a compressed archive of the data available to you."
        control={() => (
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
        )}
      />
      {request.isError && <FieldMessage>{errorMessage(request.error)}</FieldMessage>}
      {exports.length > 0 && (
        <ul className="m-0 flex w-full flex-col gap-3 p-0">
          {exports.map((entry) => (
            <ExportRow key={entry.id} organization={id} entry={entry} />
          ))}
        </ul>
      )}
    </SettingsGroup>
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

function Deletion({ deadline, refresh }: { deadline: string | null; refresh: Refresh }) {
  const [confirm, setConfirm] = useState(false);
  const schedule = useMutation({
    mutationFn: lifecycleApi.schedule,
    onSuccess: async () => {
      await refresh();
      setConfirm(false);
    },
  });
  const cancel = useMutation({ mutationFn: lifecycleApi.cancel, onSuccess: refresh });
  return (
    <SettingsGroup title="Account deletion">
      <SettingsRow
        label="Delete account"
        description={
          deadline === null
            ? `Deletion can be cancelled for ${DATA_DELETION_GRACE_DAYS} days.`
            : `Deletion scheduled for ${formatDate(deadline)}.`
        }
        className="flex-wrap"
        control={() =>
          deadline === null ? (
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
          ) : (
            <Button
              touchTarget
              onClick={() => {
                cancel.mutate();
              }}
              disabled={cancel.isPending}
            >
              Cancel deletion
            </Button>
          )
        }
      />
      {deadline !== null && (
        <span role="status" className="sr-only">
          Deletion scheduled for {formatDate(deadline)}.
        </span>
      )}
      {cancel.isError && <FieldMessage>{errorMessage(cancel.error)}</FieldMessage>}
      <ConfirmDialog
        open={confirm}
        destructive
        title="Schedule deletion of this account?"
        description="Your account, sessions, and credentials will be removed when the grace period ends."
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
    </SettingsGroup>
  );
}
