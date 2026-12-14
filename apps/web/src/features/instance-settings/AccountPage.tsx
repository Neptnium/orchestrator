import { Button } from '../../ui/Button';
import { SettingsRow } from '../../ui/SettingsRow';
import { useLogout } from '../auth/use-logout';
import { InstanceSettingsLayout } from './InstanceSettingsLayout';
import { SettingsGroup } from './SettingsGroup';

/**
 * Personal account and session settings.
 * @returns The account section, including sign-out.
 */
export function AccountPage() {
  const logout = useLogout();
  return (
    <InstanceSettingsLayout title="Account">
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
