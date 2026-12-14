import { MeSchema } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { apiJson, apiUploadJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { SettingsRow } from '../../ui/SettingsRow';
import { TextField } from '../../ui/TextField';
import { AccountAvatar, accountName } from '../auth/AccountFooter';
import { authKeys, meQuery } from '../auth/queries';
import { useLogout } from '../auth/use-logout';
import { InstanceSettingsLayout } from './InstanceSettingsLayout';
import { SettingsGroup } from './SettingsGroup';

const profilePath = '/api/auth/me';
const avatarPath = `${profilePath}/avatar`;

type ProfileEdit = { name: string | null } | { file: File } | 'remove-avatar';

/**
 * Personal account and session settings.
 * @returns The profile editor and sign-out action.
 */
export function AccountPage() {
  const logout = useLogout();
  const { data: user } = useQuery(meQuery());
  const client = useQueryClient();
  const [draftName, setDraftName] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const profile = useMutation({
    mutationFn: (edit: ProfileEdit) => {
      if (edit === 'remove-avatar') return apiJson('DELETE', avatarPath, MeSchema);
      if ('file' in edit) return apiUploadJson(avatarPath, MeSchema, edit.file);
      return apiJson('PATCH', profilePath, MeSchema, { displayName: edit.name });
    },
    onSuccess: (updated, edit) => {
      client.setQueryData(authKeys.me, updated);
      if (edit !== 'remove-avatar' && 'name' in edit) setDraftName(null);
    },
  });
  const savedName = user?.displayName ?? '';
  const name = draftName ?? savedName;
  const disabled = user === undefined || profile.isPending;
  return (
    <InstanceSettingsLayout title="Account">
      <SettingsGroup title="Profile">
        <div className="flex min-w-0 items-center gap-3 border-b border-line py-4">
          <AccountAvatar user={user} className="size-12 text-title" />
          <div className="min-w-0">
            <div className="truncate text-ui font-semibold text-ink">{accountName(user)}</div>
            <div className="truncate text-secondary text-ink-3">{user?.email}</div>
          </div>
        </div>
        <form
          className="flex flex-wrap items-end gap-2 border-b border-line py-3"
          onSubmit={(event) => {
            event.preventDefault();
            profile.mutate({ name: name.trim() || null });
          }}
        >
          <TextField
            label="Display name"
            className="flex-1"
            value={name}
            maxLength={64}
            disabled={disabled}
            onChange={(event) => {
              setDraftName(event.currentTarget.value);
            }}
          />
          <Button
            type="submit"
            variant="primary"
            touchTarget
            disabled={disabled || name.trim() === savedName}
          >
            Save name
          </Button>
        </form>
        <SettingsRow
          label="Profile picture"
          description="PNG, JPEG, or WebP, up to 1 MiB."
          control={() => (
            <div className="flex flex-wrap justify-end gap-1">
              <input
                ref={fileInput}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file !== undefined) profile.mutate({ file });
                }}
              />
              <Button touchTarget disabled={disabled} onClick={() => fileInput.current?.click()}>
                Upload picture
              </Button>
              {user?.avatarUrl !== undefined && (
                <Button
                  touchTarget
                  disabled={disabled}
                  onClick={() => {
                    profile.mutate('remove-avatar');
                  }}
                >
                  Remove picture
                </Button>
              )}
            </div>
          )}
        />
        {profile.isError && (
          <p role="alert" className="py-2 text-secondary text-red">
            {errorMessage(profile.error)}
          </p>
        )}
      </SettingsGroup>
      <SettingsGroup title="Session">
        <SettingsRow
          label="Log out"
          description="End your session in this browser."
          control={() => (
            <Button
              touchTarget
              disabled={logout.isPending}
              onClick={() => {
                logout.mutate();
              }}
            >
              {logout.isPending ? 'Logging out…' : 'Log out'}
            </Button>
          )}
        />
      </SettingsGroup>
    </InstanceSettingsLayout>
  );
}
