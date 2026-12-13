import { createHmac, timingSafeEqual } from 'node:crypto';
import { IdSchema } from '@app/protocol';
import { z } from 'zod';
import { slackPermissionActions } from './chat-messages.js';

const blockAction = z.object({
  type: z.literal('block_actions'),
  team: z.object({ id: z.string() }),
  user: z.object({ id: z.string() }),
  channel: z.object({ id: z.string() }),
  actions: z.tuple([
    z.object({
      type: z.literal('button'),
      action_id: z.enum([slackPermissionActions.allow, slackPermissionActions.deny]),
      value: z.string(),
    }),
  ]),
});

/**
 * Checks Slack's v0 signature against the unmodified request bytes.
 * @param secret - Signing secret for the target destination.
 * @param body - Raw form body.
 * @param timestamp - Slack's Unix timestamp header.
 * @param signature - Slack's signature header.
 * @param now - Current wall clock in milliseconds.
 * @returns True for a valid signature within five minutes of the current time.
 */
export function verifySlackSignature(
  secret: string,
  body: Buffer,
  timestamp: string | undefined,
  signature: string | undefined,
  now = Date.now(),
): boolean {
  if (
    timestamp === undefined ||
    !/^\d{1,12}$/.test(timestamp) ||
    signature === undefined ||
    !/^v0=[0-9a-f]{64}$/.test(signature) ||
    Math.abs(now - Number(timestamp) * 1000) > 5 * 60_000
  )
    return false;
  const expected = createHmac('sha256', secret).update(`v0:${timestamp}:`).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'));
}

/**
 * Decodes the untrusted callback fields needed to locate and verify the destination.
 * @param body - Raw Slack form body.
 * @returns Parsed routing fields for a supported button, or null.
 */
export function parseSlackAction(body: Buffer) {
  const values = new URLSearchParams(body.toString('utf8')).getAll('payload');
  if (values.length !== 1 || values[0] === undefined) return null;
  try {
    const {
      user,
      channel,
      team,
      actions: [action],
    } = blockAction.parse(JSON.parse(values[0]));
    const [destinationId, notificationId] = z
      .tuple([IdSchema, IdSchema])
      .parse(action.value.split('.'));
    return {
      teamId: team.id,
      userId: user.id,
      channelId: channel.id,
      destinationId,
      notificationId,
      decision:
        action.action_id === slackPermissionActions.allow ? ('allow' as const) : ('deny' as const),
    };
  } catch {
    return null;
  }
}
