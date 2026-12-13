// @vitest-environment jsdom
import type { ChatNotificationSettings } from '@app/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { hasText, named, renderApp, typeInto, waitFor } from '../../../test/app';
import { cleanup, click } from '../../../test/dom';
import { error, json, noContent } from '../../../test/fixtures/v2/responses';
import { project, projectRecord } from '../../../test/fixtures/v2/shared/project';

const initial: ChatNotificationSettings = {
  available: true,
  interactionUrl: 'https://app.example.test/api/webhooks/slack/interactions',
  slack: 'unconfigured',
  teams: 'unconfigured',
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('connects a Slack webhook, clears its input on save and tests the destination', async () => {
  const account = '/api/notifications/chat';
  let settings = initial;
  const app = await renderApp({
    route: '/settings/notifications',
    respond: ({ method, pathname }) => {
      if (pathname === account) return json(200, settings);
      if (pathname === `${account}/slack` && method === 'PUT') {
        settings = { ...settings, slack: { kind: 'slack_webhook', approvals: false } };
        return noContent();
      }
      if (pathname === `${account}/slack/test`) return noContent();
      return undefined;
    },
  });
  const button = await waitFor(() => named<HTMLButtonElement>('button', 'Connect Slack'));
  click(button);
  const field = document.querySelector<HTMLInputElement>('input[name="webhookUrl"]');
  expect(field?.type).toBe('password');
  const webhook = 'https://hooks.slack.com/services/TEST/TEST/example';
  typeInto(field!, webhook);
  click(named('button', 'Save destination')!);
  const test = await waitFor(() => named<HTMLButtonElement>('button', 'Send Slack test'));
  expect(document.querySelector('input[name="webhookUrl"]')).toBeNull();
  expect(app.requests).toContainEqual({
    path: `${account}/slack`,
    method: 'PUT',
    body: { kind: 'slack_webhook', webhookUrl: webhook },
  });
  click(test);
  await waitFor(() => hasText('The provider accepted the test notification.'));
  expect(app.requests).toContainEqual({ path: `${account}/slack/test`, method: 'POST', body: {} });
});

it('loads the Notifications tab in project settings and tests an inherited Teams workflow', async () => {
  const path = `/api/projects/${project.id}/notifications/chat`;
  const app = await renderApp({
    route: `/projects/${project.id}/board?settings=${project.id}&settingsTab=notifications`,
    respond: ({ pathname }) => {
      if (pathname === `/api/projects/${project.id}`) return json(200, projectRecord());
      if (pathname === path)
        return json(200, { ...initial, slack: 'disabled', teams: 'inherited' });
      if (pathname === `${path}/teams/test`)
        return error(502, 'Bad Gateway', 'The provider could not accept the test notification');
      return undefined;
    },
  });
  const test = await waitFor(() => named<HTMLButtonElement>('button', 'Send Microsoft Teams test'));
  expect(hasText('Using account settings · Notifications only')).toBe(true);
  click(test);
  await waitFor(() => hasText('The provider could not accept the test notification'));
  expect(app.requests).toContainEqual({ path: `${path}/teams/test`, method: 'POST', body: {} });
});
