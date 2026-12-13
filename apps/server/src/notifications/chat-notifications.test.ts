import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { chatMessage } from './chat-messages.js';
import { validateChatDestination } from './chat-transport.js';
import { parseSlackAction, verifySlackSignature } from './slack-interactions.js';

describe('Slack interactions', () => {
  it('checks the exact bytes, signing key and timestamp window', () => {
    const body = Buffer.from('payload=%7B%22title%22%3A%22before+%26+after%22%7D');
    const key = randomBytes(32).toString('hex');
    const timestamp = '1780000000';
    const now = Number(timestamp) * 1000;
    const signature = `v0=${createHmac('sha256', key).update(`v0:${timestamp}:`).update(body).digest('hex')}`;
    expect(verifySlackSignature(key, body, timestamp, signature, now)).toBe(true);
    expect(verifySlackSignature('another key', body, timestamp, signature, now)).toBe(false);
    expect(
      verifySlackSignature(
        key,
        Buffer.from(body.toString().replace('+', '%20')),
        timestamp,
        signature,
        now,
      ),
    ).toBe(false);
    expect(verifySlackSignature(key, body, timestamp, signature, now + 300_001)).toBe(false);
    expect(verifySlackSignature(key, body, timestamp, signature, now - 300_001)).toBe(false);
    expect(verifySlackSignature(key, body, '1.78e9', signature, now)).toBe(false);
    expect(verifySlackSignature(key, body, timestamp, signature.slice(0, -1), now)).toBe(false);
  });

  it('accepts a single supported button with two UUIDs', () => {
    const destinationId = randomUUID();
    const notificationId = randomUUID();
    const action = {
      type: 'block_actions',
      user: { id: 'U001' },
      team: { id: 'T001' },
      channel: { id: 'C001' },
      actions: [
        {
          type: 'button',
          action_id: 'permission_deny',
          value: `${destinationId}.${notificationId}`,
        },
      ],
    };
    const encode = () => new URLSearchParams({ payload: JSON.stringify(action) }).toString();
    expect(parseSlackAction(Buffer.from(encode()))).toEqual({
      destinationId,
      notificationId,
      userId: 'U001',
      teamId: 'T001',
      channelId: 'C001',
      decision: 'deny',
    });
    expect(parseSlackAction(Buffer.from(`${encode()}&${encode()}`))).toBeNull();
    action.actions.push(...action.actions);
    expect(parseSlackAction(Buffer.from(encode()))).toBeNull();
  });
});

describe('Chat messages and endpoints', () => {
  it('sends a Teams card with a link, without permission actions', () => {
    const url = 'https://app.example.test/sessions/123';
    const card = chatMessage(
      { kind: 'teams_webhook', webhookUrl: 'unused in payload' },
      {
        title: 'Needs input',
        description: 'Open the session',
        context: 'Some [project]',
        url,
        approval: { value: 'unused', title: 'Tool detail', decisions: ['allow', 'deny'] },
      },
    );
    expect(card).toMatchObject({
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          content: {
            body: [{ text: 'Needs input' }, { text: 'Open the session\nSome \\[project\\]' }],
            actions: [{ type: 'Action.OpenUrl', url }],
          },
        },
      ],
    });
    expect(JSON.stringify(card)).not.toContain('Tool detail');
  });

  it('accepts provider HTTPS webhook shapes and rejects other addresses', () => {
    const path = '/services/TTEST/BTEST/example';
    expect(
      validateChatDestination({
        kind: 'slack_webhook',
        webhookUrl: `https://hooks.slack.com${path}`,
      }),
    ).toBe('slack');
    expect(
      validateChatDestination({
        kind: 'teams_webhook',
        webhookUrl: 'https://example.webhook.office.com/webhookb2/example',
      }),
    ).toBe('teams');
    expect(
      validateChatDestination({
        kind: 'teams_webhook',
        webhookUrl:
          'https://example.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/flow/triggers/manual/paths/invoke?sig=example',
      }),
    ).toBe('teams');
    for (const host of [
      'hooks.slack.com.example.test',
      'hooks.slack.com:8443',
      'wrong@hooks.slack.com',
      '127.0.0.1',
    ]) {
      expect(() =>
        validateChatDestination({ kind: 'slack_webhook', webhookUrl: `https://${host}${path}` }),
      ).toThrow();
    }
    expect(() =>
      validateChatDestination({
        kind: 'teams_webhook',
        webhookUrl: 'https://example.api.powerplatform.com/internal?sig=example',
      }),
    ).toThrow();
  });
});
