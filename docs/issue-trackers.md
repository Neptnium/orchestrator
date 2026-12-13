# Start a task from an issue

In **Project settings → Issue tracker**, link one tracker to the project. Its
issues appear in **New task → Start from issue**. The picker shows up to 20
recent issues or matches for a key or search term and refreshes every 30
seconds while open. Select an issue, choose an agent, and start the task. The
session opens with a prompt containing the current issue title, link, and
description. You can edit the task's display title before starting.

## Connect a tracker

- **GitHub Issues.** Connect a GitHub App that serves the project's repository
  in **Settings → Source control**. New Apps created from the settings page
  request **Issues: Read and write**. For an existing App, add the permission
  in its GitHub settings and approve the change on its installation.
  [GitHub issue comment permissions](https://docs.github.com/en/rest/issues/comments)
- **Jira Cloud.** Enter the site's hostname (such as
  `example.atlassian.net`), its project key, and the Atlassian account email
  and API token. Enter the Cloud ID when using a scoped token. The credential
  needs permission to browse the project and create and edit its own issue
  comments.
  [Atlassian API tokens](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/)
- **Linear.** Enter the team UUID and a personal API key that can read the team
  and create and edit its own comments. Linear provides the team UUID in
  the team's settings under the team ID copy action.
  [Linear API keys](https://linear.app/developers/graphql)

The server requires `ORCH_ENVIRONMENT_KEY` to store Jira or Linear
credentials. It seals them in Postgres and returns only the link's
non-secret settings. To replace a token, save the same tracker scope with the
new credential. For Jira, keep the same site and project key when switching
between classic and scoped tokens. Add or remove the Cloud ID as needed.
Use the same provider account if it must edit comments that account created.
To rotate the server's encryption key, configure the former
key in `ORCH_ENVIRONMENT_PREVIOUS_KEYS` and restart the server so it can
re-seal the stored credentials.

## Updates in the issue tracker

When a pull request is linked to an issue-backed session, the server posts its
URL and status on the issue. It edits that comment as the PR or its checks
change. If the comment was deleted, the next change posts a replacement.
The server polls for pending deliveries and retries a refused
request. The ticket's workflow status is controlled in the tracker.

Disconnecting or replacing the tracker scope ends comment updates for
sessions linked to that scope. Existing sessions and their opening prompts
remain available. If a tracker creates a comment but the server loses the
response, a retry can create a duplicate.
