# Slack and Microsoft Teams notifications

Open **Slack and Teams settings** from the notification bell to set your
account destinations. For a single project, use **Project settings →
Notifications**. Slack and Teams each have their own account default.
A project can use that default, connect a different destination, or disable
delivery. Use **Send test** after saving. The test reports acceptance by the
provider. Check the destination channel or the workflow's run history to
confirm it appeared.

The server needs `ORCH_ENVIRONMENT_KEY`, the same key used for settings
encryption. Credentials are write-only. Use **Replace** to enter a fresh
token, webhook URL or Slack signing secret. When rotating the server's
encryption key, keep the former key in `ORCH_ENVIRONMENT_PREVIOUS_KEYS`
until startup can re-seal the destinations. Set `ORCH_PUBLIC_ORIGIN` to
the browser-facing origin to put session links in messages.

## Slack

Choose an incoming webhook to post to the channel selected in Slack. To use
a bot instead, grant the Slack app the `chat:write` bot scope, install it
in your workspace, and add the bot to the destination channel. In
notification settings enable **Use a Slack app bot token** and enter its
bot token and the destination channel ID. [Slack incoming webhooks](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/),
[Slack posting API](https://docs.slack.dev/reference/methods/chat.postMessage/).

### Permission approvals

Use a Slack app installed in a workspace, with either its bot token or its
incoming webhook. Set `ORCH_PUBLIC_ORIGIN` to a public HTTPS origin that
Slack can reach. In the Slack app's **Interactivity & Shortcuts** settings,
enable interactivity and paste the **Slack Interactivity Request URL**
shown in notification settings. Then enter the app's signing secret, the
workspace ID and the Slack member ID of the person authorized to answer
for your account. For bot delivery the server also checks the configured
channel ID against the click. Other channel members can see the message,
so choose a channel appropriate for the notification content.
[Slack interactivity setup](https://docs.slack.dev/interactivity/handling-user-interaction/).

When a permission notification offers a one-time choice, Slack displays the
permission title and any available **Allow once** or **Deny once** buttons.
Open the linked session for full request details and any other choices.
Each alert's buttons apply to the request that raised it. If several
requests are covered by one alert, answer the others in the session.
Replacing or disconnecting a destination invalidates its old buttons.
Clicking again after an answer has been queued has no further effect.

## Microsoft Teams

In Teams **Workflows**, use a template that receives a webhook and posts
to a channel or chat, or create a flow with **When a Teams webhook request
is received** and an action that posts its Adaptive Card. Choose the
**Anyone** trigger option so the server can call the workflow with the
generated signed URL. Paste that URL into the Teams destination field. An
existing Teams incoming webhook URL also works while the tenant supports
it. [Teams webhook setup](https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook).

Teams is notification-only. The supported webhook sends a card to Teams.
Collecting card responses would require a separate workflow or app with
an authenticated route back to the server. Use **Open session** on the
card to answer in the web app.
