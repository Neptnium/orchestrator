import { isAllowed } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { meQuery } from '../auth/queries';
import { InstanceSettingsLayout } from '../instance-settings/InstanceSettingsLayout';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import { organizationActor } from '../organizations/access';
import { LoginLifetimeSettings } from './LoginLifetimeSettings';
import { SsoProviders } from './SsoSettingsPage';

/**
 * Settings, Sign-in (`/settings/sign-in`), for admins: how long a login
 * lasts, then the single sign-on identity providers.
 *
 * @returns The settings page.
 */
export function SignInPage() {
  const { data: me } = useQuery(meQuery());
  const canRead = isAllowed(organizationActor(me, null), 'instance.sso.read');
  return (
    <InstanceSettingsLayout
      title="Sign-in"
      description="How people sign in: how long a login lasts, and the identity providers they can use."
    >
      {canRead && <LoginLifetimeSettings />}
      <SettingsGroup title="Single sign-on" className="py-4">
        <SsoProviders />
      </SettingsGroup>
    </InstanceSettingsLayout>
  );
}
