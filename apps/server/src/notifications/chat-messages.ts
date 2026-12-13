import type { ChatDestination, PermissionDecisionKind } from '@app/protocol';

/** One-time choices displayed for a single Slack permission request. */
export interface ApprovalMessage {
  value: string;
  title: string;
  decisions: PermissionDecisionKind[];
}

/** Provider-neutral notification content used to render chat messages. */
export interface ChatMessage {
  title: string;
  description: string;
  context: string | null;
  url: string | null;
  approval?: ApprovalMessage;
}

/** Slack action IDs used for permission decisions. */
export const slackPermissionActions = {
  allow: 'permission_allow',
  deny: 'permission_deny',
} as const;

const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });
const textBlock = (text: string) => ({ type: 'TextBlock', text, wrap: true });
const slackEscape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const markdownEscape = (text: string) => text.replace(/[\\`*_{}[\]()#+.!<>|-]/g, '\\$&');

/**
 * Builds a Slack Block Kit message or a Teams Adaptive Card.
 * @param destination - Selected delivery configuration.
 * @param message - Notification text, session link and optional one-time choices.
 * @returns Provider-specific JSON body.
 */
export function chatMessage(destination: ChatDestination, message: ChatMessage): object {
  const { title, description, context, url, approval } = message;
  const details = [title, description, context].filter(Boolean).join('\n').slice(0, 1800);
  if (destination.kind === 'teams_webhook') {
    return {
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          contentUrl: null,
          content: {
            type: 'AdaptiveCard',
            version: '1.2',
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            body: [
              { ...textBlock(markdownEscape(title.slice(0, 300))), weight: 'Bolder' },
              textBlock(
                markdownEscape([description, context].filter(Boolean).join('\n').slice(0, 1500)),
              ),
            ],
            actions: url === null ? [] : [{ type: 'Action.OpenUrl', title: 'Open session', url }],
          },
        },
      ],
    };
  }
  const fallback = approval === undefined ? details : `${details}\n${approval.title}`;
  return {
    ...(destination.kind === 'slack_bot' ? { channel: destination.channelId } : {}),
    text: slackEscape(fallback),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: 'section', text: plain(fallback) },
      ...(url === null
        ? []
        : [
            {
              type: 'section',
              text: { type: 'mrkdwn', text: `<${slackEscape(url)}|Open session>` },
            },
          ]),
      ...(approval === undefined
        ? []
        : [
            {
              type: 'actions',
              elements: approval.decisions.map((decision) => ({
                type: 'button',
                action_id: slackPermissionActions[decision],
                text: plain(decision === 'allow' ? 'Allow once' : 'Deny once'),
                value: approval.value,
                ...(decision === 'deny' ? { style: 'danger' } : {}),
              })),
            },
          ]),
    ],
  };
}
