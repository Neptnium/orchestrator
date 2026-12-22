import { ShareLinksController } from './share-links/share-links.controller.js';
import { AllowedHosts } from './common/allowed-hosts.js';
import { StreamLimits } from './streams/stream-limits.service.js';
import {
  ResourceRequestsController,
  RunnerResourceRequestsController,
} from './sandboxes/resource-requests.controller.js';
import { ResourceRequestsService } from './sandboxes/resource-requests.service.js';
import { AgentJobsController } from './jobs/agent-jobs.controller.js';
import { AgentJobsService } from './jobs/agent-jobs.service.js';
import { WebhooksController } from './webhooks/webhooks.controller.js';
import { WebhooksService } from './webhooks/webhooks.service.js';
import { WebhookDispatcher } from './webhooks/webhook-dispatcher.js';
import { WebhookTransport } from './webhooks/webhook-transport.js';
import { PersonalTokensService } from './public-api/personal-tokens.service.js';
import { PersonalTokensController } from './public-api/personal-tokens.controller.js';
import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AgentAccountsController } from './agent-accounts/agent-accounts.controller.js';
import { OrganizationAgentAccountsController } from './agent-accounts/organization-agent-accounts.controller.js';
import { AgentAccountsService } from './agent-accounts/agent-accounts.service.js';
import { ModelCatalogRefreshService } from './agent-accounts/model-catalog-refresh.service.js';
import { AgentLoginsService } from './agent-accounts/agent-logins.service.js';
import { DatabaseAgentCredentialProvider } from './agent-accounts/database-agent-credential-provider.js';
import { RunnerAgentLoginController } from './agent-accounts/runner-agent-login.controller.js';
import { AGENT_CREDENTIAL_PROVIDER } from './agent-credentials/agent-credential-provider.js';
import { AgentCredentialsService } from './agent-credentials/agent-credentials.service.js';
import { EnvAgentCredentialProvider } from './agent-credentials/env-agent-credential-provider.js';
import { ModelGatewayTokensService } from './model-gateway/model-gateway-tokens.service.js';
import { ModelProviderTransport } from './model-gateway/model-provider-transport.js';
import { ModelRoutingController } from './model-gateway/model-routing.controller.js';
import { AgentsSettingsController } from './model-gateway/agents-settings.controller.js';
import { AgentRulesController } from './model-gateway/agent-rules.controller.js';
import { PublicLinksController } from './data-lifecycle/public-links.controller.js';
import { SignInSettingsController } from './auth/sign-in-settings.controller.js';
import { ModelGatewayService } from './model-gateway/model-gateway.service.js';
import { RunnerAgentCredentialController } from './agent-credentials/runner-agent-credential.controller.js';
import { ArtifactCommentsController } from './artifacts/artifact-comments.controller.js';
import { ArtifactCommentsService } from './artifacts/artifact-comments.service.js';
import { ArtifactPublicationsController } from './artifacts/artifact-publications.controller.js';
import { ArtifactPublicationsService } from './artifacts/artifact-publications.service.js';
import { ArtifactsController } from './artifacts/artifacts.controller.js';
import { ArtifactsService } from './artifacts/artifacts.service.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthService } from './auth/auth.service.js';
import { SetupController } from './auth/setup.controller.js';
import { SetupService } from './auth/setup.service.js';
import { AutomationEventsService } from './automations/automation-events.service.js';
import { AutomationRunsService } from './automations/automation-runs.service.js';
import {
  AUTOMATION_CLOCK,
  AutomationSchedules,
  type AutomationClock,
} from './automations/automation-schedules.service.js';
import { AutomationsController } from './automations/automations.controller.js';
import { AutomationsService } from './automations/automations.service.js';
import { AttachmentsController } from './blob/attachments.controller.js';
import { BLOB_STORE } from './blob/blob-store.js';
import { createBlobStore } from './blob/create-blob-store.js';
import { RunnerAttachmentsController } from './blob/runner-attachments.controller.js';
import { BrowserRelay } from './browser/browser-relay.service.js';
import { BrowserController } from './browser/browser.controller.js';
import { PreviewController } from './preview/preview.controller.js';
import { PreviewGrants } from './preview/preview-grants.service.js';
import { PreviewListener } from './preview/preview-listener.service.js';
import { PreviewOrigin } from './preview/preview-origin.js';
import { PreviewRelay } from './preview/preview-relay.service.js';
import { EVENT_BUS } from './bus/event-bus.js';
import { createEventBus } from './bus/create-event-bus.js';
import { JsonLogger, LOGGER } from './common/logger.js';
import { APP_CONFIG, type AppConfig } from './config/config.js';
import { createDatabase, DATABASE, type Db } from './db/database.js';
import { RunnerForwarding } from './instances/runner-forwarding.service.js';
import { ServerInstances } from './instances/server-instances.service.js';
import { CuesController } from './cues/cues.controller.js';
import { CuesService } from './cues/cues.service.js';
import { EnvironmentController } from './environment/environment.controller.js';
import { OrganizationSecretsController } from './environment/organization-secrets.controller.js';
import { OrganizationSecretsService } from './environment/organization-secrets.service.js';
import {
  ExternalSecrets,
  type ExternalSecretsProviders,
  SealedSecretsProvider,
} from './environment/secrets-provider.js';
import { externalSecretsProviders } from './environment/external-secrets-config.js';
import { EnvironmentService } from './environment/environment.service.js';
import { RunnerEnvironmentController } from './environment/runner-environment.controller.js';
import { EgressController } from './egress/egress.controller.js';
import { EgressService } from './egress/egress.service.js';
import { NetworkPolicyController } from './egress/network-policy.controller.js';
import { NetworkSettingsController } from './egress/network-settings.controller.js';
import { EventLogService } from './events/event-log.service.js';
import { GitCredentialsService } from './git-credentials/git-credentials.service.js';
import { RunnerGitController } from './git-credentials/runner-git.controller.js';
import { createGitHostProvider } from './git-host/create-git-host-provider.js';
import { GIT_HOST_PROVIDER } from './git-host/git-host-provider.js';
import { GitHubAppController } from './github/github-app.controller.js';
import { GitHubAppFlowService } from './github/github-app-flow.service.js';
import { GitHubSourceControlKit } from './github/github-source-control-kit.js';
import { GitLabConnections } from './gitlab/gitlab-connections.service.js';
import { GitLabController } from './gitlab/gitlab.controller.js';
import { SandboxTokenRevocationService } from './source-control/sandbox-token-revocation.service.js';
import { SANDBOX_TOKEN_REVOCATIONS } from './source-control/sandbox-token-revocations.js';
import {
  SOURCE_CONTROL_PROVIDER_KITS,
  type SourceControlProviderKit,
} from './source-control/source-control-kit.js';
import { SourceControlRegistry } from './source-control/source-control-registry.js';
import { SourceControlController } from './source-control/source-control.controller.js';
import { MergeRulesController } from './source-control/merge-rules.controller.js';
import { SourceControlService } from './source-control/source-control.service.js';
import { IssueCommentDelivery } from './issue-trackers/issue-comment-delivery.service.js';
import { IssueDetailController } from './issue-trackers/issue-detail.controller.js';
import { IssueDetailService } from './issue-trackers/issue-detail.service.js';
import { IssueTrackersController } from './issue-trackers/issue-trackers.controller.js';
import { IssueTrackersService } from './issue-trackers/issue-trackers.service.js';
import { TaskSyncController } from './task-sync/task-sync.controller.js';
import { TaskSyncService } from './task-sync/task-sync.service.js';
import { SourceControlSecrets } from './source-control/source-control-secrets.js';
import { OidcClient } from './sso/oidc-client.js';
import { ScimController, ScimSettingsController } from './scim/scim.controller.js';
import { ScimService } from './scim/scim.service.js';
import { SamlLoginController, SamlSettingsController } from './sso/saml.controller.js';
import { SamlService } from './sso/saml.service.js';
import { SsoLoginController } from './sso/sso-login.controller.js';
import { SsoLoginService } from './sso/sso-login.service.js';
import { SsoProvidersService } from './sso/sso-providers.service.js';
import { SsoSettingsController } from './sso/sso-settings.controller.js';
import { SSO_USER_PROVISIONING } from './sso/sso-user-provisioning.js';
import { HealthController } from './health/health.controller.js';
import { Metrics } from './observability/metrics.js';
import { MetricsController } from './observability/metrics.controller.js';
import { MetricsEndpoint } from './observability/metrics-endpoint.js';
import { traceQuery } from './observability/tracing.js';
import { AttachmentRetentionService } from './jobs/attachment-retention.service.js';
import { AuditController } from './audit/audit.controller.js';
import { DataDeletion } from './data-lifecycle/data-deletion.js';
import { DataExports } from './data-lifecycle/data-exports.js';
import { DataLifecycleController } from './data-lifecycle/data-lifecycle.controller.js';
import { DataRetentionWorker } from './data-lifecycle/data-retention.js';
import { LifecycleSettings } from './data-lifecycle/data-settings.js';
import { AuditService } from './audit/audit.service.js';
import { BlobCleanupService } from './jobs/blob-cleanup.service.js';
import { JobsService } from './jobs/jobs.service.js';
import { ChatDeliveryService } from './notifications/chat-delivery.service.js';
import { ChatDestinationsService } from './notifications/chat-destinations.service.js';
import { ChatNotificationsController } from './notifications/chat-notifications.controller.js';
import { ChatTransport } from './notifications/chat-transport.js';
import { SlackInteractionsController } from './notifications/slack-interactions.controller.js';
import { NotificationsController } from './notifications/notifications.controller.js';
import { NotificationsService } from './notifications/notifications.service.js';
import { NotificationStream } from './notifications/notification-stream.js';
import { PushController } from './notifications/push.controller.js';
import { PushService } from './notifications/push.service.js';
import { PushTransport } from './notifications/push-transport.js';
import { OrchestratorController } from './orchestrator/orchestrator.controller.js';
import { OrchestratorService } from './orchestrator/orchestrator.service.js';
import { OrchestratorToolsService } from './orchestrator/orchestrator-tools.service.js';
import { WORKER_WAIT_NOTIFICATIONS } from './orchestrator/worker-notifications.js';
import { WorkerWaitingService } from './orchestrator/worker-waiting.service.js';
import { WorkerReportsService } from './worker-reports/worker-reports.service.js';
import { ProjectSettingsService } from './project-settings/project-settings.service.js';
import { DefaultBranchResolver } from './projects/default-branch.js';
import { ProjectStreamService } from './projects/project-stream.service.js';
import { TeamsController } from './teams/teams.controller.js';
import { KillSwitchController } from './kill-switch/kill-switch.controller.js';
import { KillSwitchService } from './kill-switch/kill-switch.service.js';
import { TeamsService } from './teams/teams.service.js';
import { OrganizationAccess } from './organizations/organization-access.js';
import { OrganizationPoliciesController } from './organizations/organization-policies.controller.js';
import { OrganizationPoliciesService } from './organizations/organization-policies.service.js';
import { OrganizationsController } from './organizations/organizations.controller.js';
import { OrganizationsService } from './organizations/organizations.service.js';
import { InvitationsController } from './organizations/invitations.controller.js';
import { InvitationsService } from './organizations/invitations.service.js';
import { RepositoryGrantMigration } from './organizations/repository-grant-migration.js';
import { RepositoryGrantsController } from './organizations/repository-grants.controller.js';
import { RepositoryGrantsService } from './organizations/repository-grants.service.js';
import { ProjectsController } from './projects/projects.controller.js';
import { OnboardingController } from './onboarding/onboarding.controller.js';
import { ProjectsService } from './projects/projects.service.js';
import { PinsController } from './pins/pins.controller.js';
import { PinsService } from './pins/pins.service.js';
import {
  MemoryController,
  OrganizationMemoryController,
  ProjectMemoryController,
  RunnerMemoryController,
} from './memory/memory.controller.js';
import { MemoryService } from './memory/memory.service.js';
import { ContextController, RunnerContextController } from './context/context.controller.js';
import { ContextService } from './context/context.service.js';
import { SessionInstructionsController } from './sessions/session-instructions.controller.js';
import { SessionInstructionsService } from './sessions/session-instructions.service.js';
import { REVIEW_PULL_REQUESTS, type ReviewInputs } from './reviews/review-inputs.js';
import { ReviewProjection } from './reviews/review-projection.js';
import { ReviewReconciler } from './reviews/review-reconciler.js';
import { ReviewsController } from './reviews/reviews.controller.js';
import { ReviewsService } from './reviews/reviews.service.js';
import { GitHubWebhookController } from './pull-requests/github-webhook.controller.js';
import { PullRequestSyncService } from './pull-requests/pull-request-sync.service.js';
import { PullRequestDocumentController } from './pull-requests/pull-request-document.controller.js';
import { PullRequestDocumentService } from './pull-requests/pull-request-document.service.js';
import { PullRequestsController } from './pull-requests/pull-requests.controller.js';
import { MergeController, RunnerMergeController } from './pull-requests/merge.controller.js';
import { RunnerPullRequestEditController } from './pull-requests/pull-request-edit.controller.js';
import { PullRequestEditService } from './pull-requests/pull-request-edit.service.js';
import { PublicRepositoryReader } from './source-control/public-repository-reader.js';
import { MergeService } from './pull-requests/merge.service.js';
import {
  findLinkedPullRequest,
  PullRequestsService,
} from './pull-requests/pull-requests.service.js';
import { SessionActivityService } from './pull-requests/session-activity.service.js';
import { RunnerGateway } from './runner-gateway/runner-gateway.js';
import { RunnerTls } from './runner-tls/runner-tls.service.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from './sandbox/sandbox-provider.js';
import { ProjectSandboxImages } from './sandbox/project-sandbox-images.service.js';
import { RepositoryBuildContext } from './sandbox/repository-build-context.js';
import { SandboxRegistryService } from './sandbox/sandbox-registry.service.js';
import { AdminSandboxesController } from './sandboxes/admin-sandboxes.controller.js';
import { AdminSandboxesService } from './sandboxes/admin-sandboxes.service.js';
import { SandboxesController } from './sandboxes/sandboxes.controller.js';
import { SandboxesService } from './sandboxes/sandboxes.service.js';
import { CommandsService } from './sessions/commands.service.js';
import { SessionStreamService } from './sessions/session-stream.service.js';
import { DriversController } from './sessions/drivers.controller.js';
import { SessionHandoffController } from './sessions/session-handoff.controller.js';
import { SessionHandoffService } from './sessions/session-handoff.service.js';
import { SessionsController } from './sessions/sessions.controller.js';
import { SessionPresenceController } from './sessions/presence/session-presence.controller.js';
import { SessionPresenceService } from './sessions/presence/session-presence.service.js';
import { WorkspaceController } from './sessions/workspace.controller.js';
import { ReviewThreadsController } from './workspace-review/review-threads.controller.js';
import { SessionsService } from './sessions/sessions.service.js';
import { BudgetRollups } from './budgets/budget-rollups.service.js';
import { BudgetsController } from './budgets/budgets.controller.js';
import { BudgetsService } from './budgets/budgets.service.js';
import { TurnAdmissionController } from './budgets/turn-admission.controller.js';
import { UsageLimitStatusController } from './budgets/usage-limit-status.controller.js';
import { UsageController } from './usage/usage.controller.js';

/** Everything the application module needs from its creator. */
export interface AppModuleOptions {
  /** Validated configuration. */
  config: AppConfig;
  /** Root logger. */
  logger: JsonLogger;
  /** Optional reference clock for automation runs and previews. */
  automationClock?: AutomationClock;
  /** The sandbox provider selected by `config.sandbox.provider` (or a test double). */
  sandboxProvider: SandboxProvider;
  /** Optional adapter for pull request snapshots. */
  reviewInputs?: ReviewInputs;
  /** Optional overrides for the external secrets adapters. */
  secretsProviders?: ExternalSecretsProviders;
}

/**
 * Root NestJS module.
 *
 * @remarks
 * A dynamic module so the configuration and the selected interface
 * implementations are chosen by the caller (`main.ts` or a test), not by
 * module-level side effects. The EventBus, BlobStore, GitHostProvider and
 * AgentCredentialProvider implementations are picked from the configuration
 * here. Each module gets its own metrics registry (`Metrics`).
 */
@Module({})
export class AppModule {
  /**
   * Builds the module for a configuration.
   *
   * @param options - Configuration, logger and sandbox provider.
   * @returns The dynamic module.
   */
  static forRoot(options: AppModuleOptions): DynamicModule {
    const { config, logger, sandboxProvider, reviewInputs } = options;
    return {
      module: AppModule,
      controllers: [
        AuthController,
        PersonalTokensController,
        WebhooksController,
        SetupController,
        OrganizationsController,
        TeamsController,
        KillSwitchController,
        ShareLinksController,
        OrganizationPoliciesController,
        DataLifecycleController,
        InvitationsController,
        RepositoryGrantsController,
        AttachmentsController,
        RunnerAttachmentsController,
        ArtifactsController,
        ArtifactPublicationsController,
        ArtifactCommentsController,
        AutomationsController,
        TaskSyncController,
        SessionsController,
        SessionPresenceController,
        SessionHandoffController,
        WorkspaceController,
        ReviewThreadsController,
        OnboardingController,
        ProjectsController,
        PinsController,
        MemoryController,
        ProjectMemoryController,
        OrganizationMemoryController,
        RunnerMemoryController,
        ContextController,
        RunnerContextController,
        SessionInstructionsController,
        OrchestratorController,
        BrowserController,
        PreviewController,
        DriversController,
        SandboxesController,
        AdminSandboxesController,
        ResourceRequestsController,
        RunnerResourceRequestsController,
        AgentJobsController,
        RunnerGitController,
        HealthController,
        MetricsController,
        UsageController,
        BudgetsController,
        TurnAdmissionController,
        UsageLimitStatusController,
        NotificationsController,
        ChatNotificationsController,
        SlackInteractionsController,
        PushController,
        ReviewsController,
        PullRequestsController,
        PullRequestDocumentController,
        MergeController,
        RunnerMergeController,
        RunnerPullRequestEditController,
        GitHubWebhookController,
        EnvironmentController,
        OrganizationSecretsController,
        GitLabController,
        RunnerEnvironmentController,
        RunnerAgentCredentialController,
        AgentAccountsController,
        OrganizationAgentAccountsController,
        RunnerAgentLoginController,
        ModelRoutingController,
        AgentsSettingsController,
        AgentRulesController,
        PublicLinksController,
        SignInSettingsController,
        CuesController,
        SourceControlController,
        MergeRulesController,
        AuditController,
        IssueTrackersController,
        IssueDetailController,
        GitHubAppController,
        EgressController,
        NetworkSettingsController,
        NetworkPolicyController,
        SsoLoginController,
        SamlLoginController,
        SamlSettingsController,
        ScimController,
        ScimSettingsController,
        SsoSettingsController,
      ],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: LOGGER, useValue: logger },
        {
          provide: DATABASE,
          useFactory: () =>
            createDatabase(
              config.databaseUrl,
              10,
              logger.child('database'),
              config.tracing === null ? undefined : traceQuery,
            ),
        },
        {
          provide: Metrics,
          useFactory: () => new Metrics({ processMetrics: config.metrics !== null }),
        },
        MetricsEndpoint,
        { provide: EVENT_BUS, useFactory: () => createEventBus(config, logger.child('bus')) },
        {
          provide: BLOB_STORE,
          useFactory: () => createBlobStore(config, logger.child('blob')),
        },
        { provide: SANDBOX_PROVIDER, useValue: sandboxProvider },
        {
          provide: GIT_HOST_PROVIDER,
          useFactory: () => createGitHostProvider(config.gitHost, logger.child('git-host')),
        },
        GitHubSourceControlKit,
        GitHubAppFlowService,
        GitLabConnections,
        SandboxTokenRevocationService,
        { provide: SANDBOX_TOKEN_REVOCATIONS, useExisting: SandboxTokenRevocationService },
        {
          provide: SOURCE_CONTROL_PROVIDER_KITS,
          inject: [GitHubSourceControlKit, GitLabConnections],
          useFactory: (
            github: GitHubSourceControlKit,
            gitlab: GitLabConnections,
          ): readonly SourceControlProviderKit[] => [github, gitlab],
        },
        SourceControlSecrets,
        IssueTrackersService,
        IssueDetailService,
        IssueCommentDelivery,
        TaskSyncService,
        SourceControlRegistry,
        SourceControlService,
        { provide: APP_GUARD, useClass: AuthGuard },
        AuthService,
        PersonalTokensService,
        WebhooksService,
        WebhookTransport,
        WebhookDispatcher,
        SetupService,
        { provide: OidcClient, useFactory: () => new OidcClient() },
        SsoProvidersService,
        SsoLoginService,
        SamlService,
        ScimService,
        { provide: SSO_USER_PROVISIONING, useValue: { userCreated: () => Promise.resolve() } },
        OrganizationAccess,
        TeamsService,
        KillSwitchService,
        OrganizationsService,
        InvitationsService,
        RepositoryGrantsService,
        RepositoryGrantMigration,
        EventLogService,
        SessionHandoffService,
        CommandsService,
        JobsService,
        BlobCleanupService,
        AttachmentRetentionService,
        AuditService,
        DataDeletion,
        DataExports,
        DataRetentionWorker,
        LifecycleSettings,
        NotificationsService,
        BudgetsService,
        BudgetRollups,
        ChatDeliveryService,
        ChatDestinationsService,
        ChatTransport,
        NotificationStream,
        StreamLimits,
        PushService,
        PushTransport,
        ArtifactsService,
        ArtifactPublicationsService,
        ArtifactCommentsService,
        { provide: AUTOMATION_CLOCK, useValue: options.automationClock ?? (() => new Date()) },
        AutomationSchedules,
        AgentJobsService,
        AutomationsService,
        AutomationEventsService,
        AutomationRunsService,
        SandboxesService,
        AdminSandboxesService,
        ResourceRequestsService,
        RunnerTls,
        GitCredentialsService,
        AgentAccountsService,
        AgentLoginsService,
        ModelCatalogRefreshService,
        {
          provide: AGENT_CREDENTIAL_PROVIDER,
          inject: [DATABASE, AgentAccountsService],
          useFactory: (db: Db, accounts: AgentAccountsService) =>
            new DatabaseAgentCredentialProvider(
              db,
              accounts,
              new EnvAgentCredentialProvider(config.agentCredentials),
            ),
        },
        ModelGatewayTokensService,
        ModelGatewayService,
        ModelProviderTransport,
        AgentCredentialsService,
        SessionsService,
        SessionPresenceService,
        SessionStreamService,
        DefaultBranchResolver,
        ProjectsService,
        PinsService,
        MemoryService,
        ContextService,
        SessionInstructionsService,
        ProjectStreamService,
        {
          provide: REVIEW_PULL_REQUESTS,
          useValue: reviewInputs?.pullRequests ?? { find: findLinkedPullRequest },
        },
        ReviewProjection,
        ReviewReconciler,
        ReviewsService,
        OrchestratorService,
        OrchestratorToolsService,
        { provide: WORKER_WAIT_NOTIFICATIONS, useExisting: NotificationsService },
        WorkerWaitingService,
        WorkerReportsService,
        PullRequestsService,
        PullRequestDocumentService,
        MergeService,
        PullRequestEditService,
        PublicRepositoryReader,
        SessionActivityService,
        PullRequestSyncService,
        ServerInstances,
        AllowedHosts,
        RunnerForwarding,
        RunnerGateway,
        BrowserRelay,
        PreviewGrants,
        PreviewListener,
        PreviewOrigin,
        PreviewRelay,
        ProjectSettingsService,
        OrganizationPoliciesService,
        ProjectSandboxImages,
        RepositoryBuildContext,
        SandboxRegistryService,
        EnvironmentService,
        OrganizationSecretsService,
        {
          provide: SealedSecretsProvider,
          useFactory: () => new SealedSecretsProvider(config.environmentKeys),
        },
        {
          provide: ExternalSecrets,
          useFactory: () =>
            new ExternalSecrets(
              options.secretsProviders ?? externalSecretsProviders(config.externalSecrets),
            ),
        },
        CuesService,
        EgressService,
      ],
    };
  }
}
