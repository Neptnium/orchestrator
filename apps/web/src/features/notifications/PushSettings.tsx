import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '../../ui/Button';
import { SettingsRow } from '../../ui/SettingsRow';
import { meQuery } from '../auth/queries';
import { isUnavailable, pushPublicKey } from './api';
import { preparePush, pushPermission, pushState, subscribePush, unsubscribePush } from './push';
import { pushOwner } from './push-owner';

const explanations = {
  default: 'Get alerts on this device for new notifications, even when the app is closed.',
  granted: 'Browser permission is on. Enable alerts for new notifications on this device.',
  subscribed: 'This device receives new notifications when the app is closed.',
  denied: 'Notifications are blocked in this browser’s settings.',
  unsupported: 'This browser or app installation does not support push.',
  unconfigured: 'Push is unavailable on this server.',
};

/**
 * Device push preferences. Permission is requested only in the Enable action.
 *
 * @param props - Whether the row is rendered in a settings card.
 * @returns The settings row and its status or retry control.
 */
export function PushSettings({ inSettings = false }: { inSettings?: boolean }) {
  const client = useQueryClient();
  const userId = useQuery(meQuery()).data?.id;
  const settingsKey = ['notification-push-settings', userId] as const;
  const settings = useQuery({
    queryKey: settingsKey,
    retry: false,
    queryFn: async () => {
      const permission = pushPermission();
      if (permission === null || permission === 'denied') {
        return {
          key: null,
          registration: null,
          subscribed: false,
          status: pushState(permission, null, false),
        };
      }
      const key = await pushPublicKey();
      // Prepare during the query so clicking Enable can request permission immediately.
      const registration =
        key === null
          ? ((await navigator.serviceWorker.getRegistration('/')) ?? null)
          : await preparePush();
      const subscription = await registration?.pushManager.getSubscription();
      const subscribed = subscription != null && (await pushOwner()) === userId;
      return {
        key,
        registration,
        subscribed,
        status: pushState(permission, key, subscribed),
      };
    },
  });
  const action = useMutation({
    mutationFn: async (permission: Promise<NotificationPermission> | null) => {
      const { registration, key } = settings.data ?? {};
      if (registration == null) return;
      if (permission === null) {
        await unsubscribePush(registration);
      } else if (key != null && userId !== undefined && (await permission) === 'granted') {
        await subscribePush(registration, key, userId);
      }
    },
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: settingsKey });
    },
  });
  const status = isUnavailable(action.error) ? 'unconfigured' : settings.data?.status;
  const canDisable = settings.data?.subscribed === true;
  const canToggle = canDisable || status === 'default' || status === 'granted';
  const description = settings.isError
    ? 'Could not load push settings.'
    : status === undefined
      ? 'Checking push availability…'
      : explanations[status];

  if (!inSettings && !canToggle && !settings.isError) {
    return (
      <p className="m-0 shrink-0 border-t border-line px-[18px] py-2 text-secondary text-ink-3">
        <span className="font-medium text-ink-2">Web Push</span> · <span>{description}</span>
      </p>
    );
  }

  return (
    <div className={inSettings ? undefined : 'shrink-0 border-t border-line'}>
      <SettingsRow
        className={inSettings ? 'border-b-0' : 'border-b-0 px-[18px]'}
        label="Web Push"
        description={description}
        control={({ descriptionId }) => {
          if (settings.isError) {
            return (
              <Button
                className="mobile:min-h-10"
                onClick={() => {
                  void settings.refetch();
                }}
              >
                Retry
              </Button>
            );
          }
          if (!canToggle) return null;
          return (
            <Button
              className="mobile:min-h-10"
              aria-describedby={descriptionId}
              disabled={action.isPending}
              onClick={() => {
                if (canDisable) action.mutate(null);
                else
                  action.mutate(
                    Notification.permission === 'default'
                      ? Notification.requestPermission()
                      : Promise.resolve(Notification.permission),
                  );
              }}
            >
              {canDisable ? 'Disable push' : 'Enable push'}
            </Button>
          );
        }}
      />
      {action.isError && !isUnavailable(action.error) && (
        <p role="alert" className="m-0 px-[18px] pb-2.5 text-secondary text-ink-3">
          Could not update Web Push. Try again.
        </p>
      )}
    </div>
  );
}
