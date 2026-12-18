# Session collaborators

The session owner, invited collaborators with current project access, and
owners of the session's organization can drive a session they can read. A
personal session has no organization-owner override. A project orchestrator
conversation is private to its owner. Readable sessions return HTTP 403 with code
`session_write_forbidden` for unauthorized mutations.

The session owner and organization owners manage invitations. A
collaborator can remove their own invitation. Invitation writes lock the
session row so prompt admission checks the same access state. Invitations
and queued prompts are audited with identifiers and without prompt text.
