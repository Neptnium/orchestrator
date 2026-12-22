import type {
  AuditAction,
  AuditActor,
  AuditActorKind,
  AuditEvent,
  AuditMetadataValue,
  AuditOutcome,
  AuditTargetKind,
} from '@app/protocol';
import type { StatusTone } from '../../ui/tone';

/*
 * Words of the audit log page: actions, outcomes, actors and targets, and
 * an event's details in one line. A value a newer server sends that this
 * client does not know is shown by its code.
 */

/** What each action is called on the page. */
export const ACTION_LABELS: Readonly<Record<AuditAction, string>> = {
  'auth.login': 'Login',
  'auth.logout': 'Logout',
  'auth.password_reset': 'Password reset',
  'auth.setup': 'First-run setup',
  'auth.profile_update': 'Profile updated',
  'project.create': 'Project created',
  'project.access_update': 'Project access updated',
  'project.rename': 'Project renamed',
  'project.update': 'Project changed',
  'project.archive': 'Project archived',
  'project.unarchive': 'Project restored',
  'project.settings_update': 'Project settings changed',
  'session.config_update': 'Session settings changed',
  'session.composer_takeover': 'Composer taken over',
  'session.prompt': 'Prompt sent',
  'session.collaborator_add': 'Session collaborator added',
  'session.collaborator_remove': 'Session collaborator removed',
  'session.transfer': 'Session transferred',
  'session.handoff_request': 'Session handoff requested',
  'session.handoff_accept': 'Session handoff accepted',
  'session.handoff_decline': 'Session handoff declined',
  'session.handoff_cancel': 'Session handoff cancelled',
  'session.handoff_expire': 'Session handoff expired',
  'session.continuation_request': 'Handoff note requested',
  'session.continuation_start': 'Session continuation started',
  'environment.variable_set': 'Variable set',
  'environment.variable_delete': 'Variable deleted',
  'environment.import': 'Variables imported',
  'environment.delivered': 'Environment delivered',
  'environment.delivery_failed': 'Environment delivery failed',
  'agent_account.rename': 'Agent account renamed',
  'agent_account.grant': 'Agent account access granted',
  'agent_account.revoke': 'Agent account access revoked',
  'agent_account.policy': 'Agent account sharing policy changed',
  'agent_account.session_use': 'Session started with a shared agent account',
  'agent_account.session_select': 'Session agent account changed',
  'agent_account.login': 'Agent account sign-in changed',
  'agent_credential.issue': 'Agent credential requested',
  'git_credential.issue': 'Git credential requested',
  'git_credential.revoke': 'Git credential revoked',
  'source_control.connection_create': 'Connection created',
  'source_control.connection_install': 'Connection installed',
  'source_control.connection_remove': 'Connection removed',
  'permission.approve': 'Permission approved',
  'permission.deny': 'Permission denied',
  'automation.create': 'Automation created',
  'automation.update': 'Automation changed',
  'automation.delete': 'Automation deleted',
  'task_sync.rule_create': 'Task Sync rule created',
  'task_sync.rule_update': 'Task Sync rule changed',
  'task_sync.rule_delete': 'Task Sync rule deleted',
  'runner.token_refused': 'Runner token refused',
  'attachment.delete': 'Attachment deleted',
  'budget.update': 'Budget or quota updated',
  'audit.export': 'Audit log exported',
  'organization.policy_update': 'Organization policy updated',
  'instance.policy_defaults_update': 'Instance policy defaults updated',
  'team.created': 'Team created',
  'team.renamed': 'Team renamed',
  'team.deleted': 'Team deleted',
  'team.member_added': 'Team member added',
  'team.member_removed': 'Team member removed',
  'team.grant_added': 'Team access granted',
  'team.grant_removed': 'Team access removed',
  'audit.prune': 'Audit log pruned',
  'sso.login': 'Single sign-on',
  'sso.provider_create': 'Identity provider added',
  'sso.provider_update': 'Identity provider changed',
  'sso.provider_remove': 'Identity provider removed',
  'access.denied': 'Access refused',
  'project.registry_login_set': 'Registry login set',
  'project.registry_login_remove': 'Registry login removed',
  'issue_tracker.set': 'Issue tracker connected',
  'issue_tracker.remove': 'Issue tracker disconnected',
  'cue.create': 'Cue created',
  'cue.update': 'Cue changed',
  'cue.delete': 'Cue deleted',
  'session.create': 'Session created',
  'orchestrator.ensure': 'Orchestrator started',
  'orchestrator.open': 'Orchestrator opened',
  'orchestrator.clear': 'Orchestrator conversation cleared',
  'personal_token.create': 'Personal access token created',
  'personal_token.revoke': 'Personal access token revoked',
  'agent_account.create': 'Agent account added',
  'agent_account.default_update': 'Default agent account changed',
  'agent_account.remove': 'Agent account removed',
  'agent_account.login_result': 'Agent CLI sign-in ended',
  'model_routing.update': 'Model routing changed',
  'source_control.connection_check': 'Connection checked',
  'repository_grant.create': 'Repository access granted',
  'repository_grant.revoke': 'Repository access revoked',
  'automation.run': 'Automation run requested',
  'organization.create': 'Organization created',
  'organization.update': 'Organization changed',
  'organization.delete': 'Organization deleted',
  'organization.member_role_update': 'Member role changed',
  'organization.member_remove': 'Membership removed',
  'organization.invitation_create': 'Invitation created',
  'organization.invitation_revoke': 'Invitation revoked',
  'organization.invitation_accept': 'Invitation accepted',
  'organization.invitation_register': 'Invited account registered',
  'chat_destination.set': 'Chat destination set',
  'chat_destination.remove': 'Chat destination removed',
  'chat_destination.test': 'Chat test requested',
  'push.subscription_set': 'Push subscription set',
  'push.subscription_remove': 'Push subscription removed',
  'webhook.create': 'Webhook created',
  'webhook.update': 'Webhook changed',
  'webhook.remove': 'Webhook removed',
  'webhook.test': 'Webhook test queued',
  'saml.provider_create': 'SAML provider added',
  'saml.provider_update': 'SAML metadata rotated',
  'saml.provider_delete': 'SAML provider removed',
  'scim.credential_issue': 'Provisioning credential issued',
  'scim.credential_revoke': 'Provisioning credential revoked',
  'scim.mappings_update': 'Provisioning role mappings updated',
  'scim.domains_update': 'Provisioning email domains updated',
  'scim.authentication_refused': 'Provisioning credential refused',
  'scim.user_create': 'Directory user created',
  'scim.user_update': 'Directory user updated',
  'scim.user_deactivate': 'Directory user deactivated',
  'scim.user_delete': 'Directory user deleted',
  'scim.group_create': 'Directory group created',
  'scim.group_update': 'Directory group updated',
  'scim.group_delete': 'Directory group deleted',
  'data.retention.update': 'Retention policy changed',
  'data.export.request': 'Data export requested',
  'data.export.link': 'Export download link issued',
  'data.export.download': 'Data archive downloaded',
  'data.deletion.schedule': 'Deletion scheduled',
  'data.deletion.cancel': 'Deletion cancelled',
  'data.deletion.complete': 'Deletion completed',
  'preview.grant_issue': 'Preview grant issued',
  'preview.grant_redeem': 'Preview opened',
  'preview.request': 'Preview request sent',
  'sandbox.idle_stop': 'Idle sandbox stopped',
  'sandbox.wake': 'Sandbox wake requested',
  'sandbox.sleep': 'Sandbox suspended by an admin',
  'sandbox.stop': 'Sandbox stopped by an admin',
  'sandbox.reset': 'Sandbox reset to a clean image',
  'sandbox.resources.request': 'Sandbox resources requested',
  'sandbox.resources.decide': 'Sandbox resources decision',
  'sandbox.resources.apply': 'Sandbox resources application',
  'pull_request.merge': 'Pull request merge',
  'pull_request.edit': 'Pull request edit by the agent',
  'pull_request.merge_request': 'Merge requested',
  'pull_request.merge_decide': 'Merge request decision',
  'share_link.created': 'Share link created',
  'share_link.revoked': 'Share link revoked',
  'share_link.redeemed': 'Share link redeemed',
  'artifact.published': 'Artifact published',
  'artifact.publication_updated': 'Artifact publication updated',
  'artifact.publication_revoked': 'Artifact publication revoked',
  'session.action_refused': 'Agent action refused in Auto',
  'memory.create': 'Memory entry added',
  'memory.propose': 'Memory entry proposed',
  'memory.update': 'Memory entry changed',
  'memory.accept': 'Memory proposal accepted',
  'memory.archive': 'Memory entry archived',
  'memory.delete': 'Memory entry deleted',
  'memory.settings_update': 'Project memory setting changed',
  'memory.policy_update': 'Organization memory policy changed',
  'organization.kill_switch.engage': 'Kill switch engaged',
  'organization.kill_switch.lift': 'Kill switch lifted',
  'context.create': 'Context document added',
  'context.update': 'Context document edited',
  'context.restore': 'Context document version restored',
  'context.delete': 'Context document deleted',
  'settings.environment_import': 'Settings imported from the environment',
  'settings.update': 'Installation setting changed',
};

/** The actions by group, as the action filter lists them. */
export const ACTION_GROUPS: readonly { label: string; actions: readonly AuditAction[] }[] = [
  {
    label: 'Sign-in',
    actions: [
      'auth.login',
      'auth.logout',
      'auth.password_reset',
      'auth.setup',
      'sso.login',
      'sso.provider_create',
      'sso.provider_update',
      'sso.provider_remove',
      'saml.provider_create',
      'saml.provider_update',
      'saml.provider_delete',
      'access.denied',
    ],
  },
  { label: 'Policies', actions: ['organization.policy_update', 'instance.policy_defaults_update'] },
  { label: 'Preview', actions: ['preview.grant_issue', 'preview.grant_redeem', 'preview.request'] },
  {
    label: 'Sandboxes',
    actions: [
      'sandbox.idle_stop',
      'sandbox.wake',
      'sandbox.sleep',
      'sandbox.stop',
      'sandbox.reset',
      'sandbox.resources.request',
      'sandbox.resources.decide',
      'sandbox.resources.apply',
    ],
  },
  {
    label: 'Projects',
    actions: [
      'project.create',
      'project.access_update',
      'project.rename',
      'project.update',
      'project.archive',
      'project.unarchive',
      'project.settings_update',
      'project.registry_login_set',
      'project.registry_login_remove',
      'issue_tracker.set',
      'issue_tracker.remove',
      'cue.create',
      'cue.update',
      'cue.delete',
    ],
  },
  {
    label: 'Sessions and permissions',
    actions: [
      'session.config_update',
      'session.collaborator_add',
      'session.collaborator_remove',
      'permission.approve',
      'permission.deny',
      'session.create',
      'session.transfer',
      'session.continuation_request',
      'session.continuation_start',
      'orchestrator.ensure',
      'orchestrator.open',
      'orchestrator.clear',
    ],
  },
  {
    label: 'Environment and credentials',
    actions: [
      'environment.variable_set',
      'environment.variable_delete',
      'environment.import',
      'environment.delivered',
      'environment.delivery_failed',
      'agent_credential.issue',
      'git_credential.issue',
      'git_credential.revoke',
      'runner.token_refused',
      'personal_token.create',
      'personal_token.revoke',
      'agent_account.create',
      'agent_account.default_update',
      'agent_account.remove',
      'agent_account.login_result',
      'agent_account.login',
      'agent_account.rename',
      'agent_account.grant',
      'agent_account.revoke',
      'agent_account.policy',
      'agent_account.session_use',
      'agent_account.session_select',
      'model_routing.update',
    ],
  },
  {
    label: 'Source control',
    actions: [
      'source_control.connection_create',
      'source_control.connection_install',
      'source_control.connection_remove',
      'source_control.connection_check',
      'repository_grant.create',
      'repository_grant.revoke',
      'pull_request.merge',
      'pull_request.edit',
      'pull_request.merge_request',
      'pull_request.merge_decide',
    ],
  },
  {
    label: 'Automations',
    actions: [
      'automation.create',
      'automation.update',
      'automation.delete',
      'automation.run',
      'task_sync.rule_create',
      'task_sync.rule_update',
      'task_sync.rule_delete',
    ],
  },
  {
    label: 'Organization',
    actions: [
      'organization.create',
      'organization.update',
      'organization.delete',
      'organization.member_role_update',
      'organization.member_remove',
      'organization.invitation_create',
      'organization.invitation_revoke',
      'organization.invitation_accept',
      'organization.invitation_register',
    ],
  },
  {
    label: 'Provisioning',
    actions: [
      'scim.credential_issue',
      'scim.credential_revoke',
      'scim.mappings_update',
      'scim.domains_update',
      'scim.authentication_refused',
      'scim.user_create',
      'scim.user_update',
      'scim.user_deactivate',
      'scim.user_delete',
      'scim.group_create',
      'scim.group_update',
      'scim.group_delete',
    ],
  },
  {
    label: 'Notifications and webhooks',
    actions: [
      'chat_destination.set',
      'chat_destination.remove',
      'chat_destination.test',
      'push.subscription_set',
      'push.subscription_remove',
      'webhook.create',
      'webhook.update',
      'webhook.remove',
      'webhook.test',
    ],
  },
  {
    label: 'Data lifecycle',
    actions: [
      'data.retention.update',
      'data.export.request',
      'data.export.link',
      'data.export.download',
      'data.deletion.schedule',
      'data.deletion.cancel',
      'data.deletion.complete',
    ],
  },
  { label: 'Organization usage', actions: ['budget.update'] },
  {
    label: 'Teams',
    actions: [
      'team.created',
      'team.renamed',
      'team.deleted',
      'team.member_added',
      'team.member_removed',
      'team.grant_added',
      'team.grant_removed',
    ],
  },
  { label: 'Files and audit log', actions: ['attachment.delete', 'audit.export', 'audit.prune'] },
  {
    label: 'Share links',
    actions: ['share_link.created', 'share_link.revoked', 'share_link.redeemed'],
  },
];

/** What each outcome is called, and its tone (the colour is never the only signal). */
export const OUTCOME_LOOK: Readonly<Record<AuditOutcome, { label: string; tone: StatusTone }>> = {
  success: { label: 'Succeeded', tone: 'green' },
  denied: { label: 'Denied', tone: 'orange' },
  failure: { label: 'Failed', tone: 'red' },
};

/** What each actor kind is called in the actor filter. */
export const ACTOR_KIND_LABELS: Readonly<Record<AuditActorKind, string>> = {
  user: 'People',
  system: 'System',
  runner: 'Runners',
  anonymous: 'Anonymous',
};

/** What each target kind is called. */
export const TARGET_KIND_LABELS: Readonly<Record<AuditTargetKind, string>> = {
  user: 'Account',
  instance: 'Server',
  project: 'Project',
  session: 'Session',
  sandbox: 'Sandbox',
  source_control_connection: 'Connection',
  automation: 'Automation',
  attachment: 'Attachment',
  audit_log: 'Audit log',
  organization: 'Organization',
  repository_grant: 'Repository grant',
  cue: 'Cue',
  agent_account: 'Agent account',
  review: 'Review',
  artifact: 'Artifact',
  identity_provider: 'Identity provider',
  provisioning: 'Provisioning',
  team: 'Team',
  scim_group: 'Directory group',
  data_export: 'Data archive',
};

/**
 * The label of an action.
 *
 * @param action - An action, known or not.
 * @returns Its label, or its code.
 */
export function actionLabel(action: string): string {
  return Object.hasOwn(ACTION_LABELS, action) ? ACTION_LABELS[action as AuditAction] : action;
}

/**
 * The label of a target kind.
 *
 * @param kind - A target kind, known or not.
 * @returns Its label, or its code.
 */
export function targetKindLabel(kind: string): string {
  return Object.hasOwn(TARGET_KIND_LABELS, kind)
    ? TARGET_KIND_LABELS[kind as AuditTargetKind]
    : kind;
}

/**
 * Shortens an id for a table cell; the whole id is in the cell's title.
 *
 * @param id - An id.
 * @returns Its first 8 characters, with an ellipsis when cut.
 */
export function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

/**
 * Who did an action, in words.
 *
 * @param actor - The actor.
 * @returns The account's email, "System", "Runner of sandbox …" or "Anonymous".
 */
export function actorText(actor: AuditActor): string {
  switch (actor.kind) {
    case 'user':
      return actor.label ?? `Account ${shortId(actor.userId)}`;
    case 'system':
      return 'System';
    case 'runner':
      return actor.sandboxId === null ? 'Runner' : `Runner of sandbox ${shortId(actor.sandboxId)}`;
    case 'anonymous':
      return 'Anonymous';
  }
}

/**
 * The id an actor filter uses: a user's or a runner's sandbox.
 *
 * @param actor - The actor.
 * @returns The id, or null for the system and anonymous requests.
 */
export function actorId(actor: AuditActor): string | null {
  if (actor.kind === 'user') return actor.userId;
  if (actor.kind === 'runner') return actor.sandboxId;
  return null;
}

/**
 * Writes one metadata value.
 *
 * @param value - The value.
 * @returns Its text.
 */
function valueText(value: AuditMetadataValue): string {
  if (Array.isArray(value)) return value.join(', ');
  if (value === null) return '—';
  return String(value);
}

/**
 * An event's details in one line: `key: value` pairs, lists joined.
 *
 * @param event - The event.
 * @returns The details, or an empty string.
 */
export function metadataText(event: Pick<AuditEvent, 'metadata'>): string {
  return Object.entries(event.metadata)
    .map(([key, value]) => `${key}: ${valueText(value)}`)
    .join(' · ');
}
