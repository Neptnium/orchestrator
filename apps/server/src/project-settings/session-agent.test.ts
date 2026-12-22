// The agent resolution table of docs/protocol.md ("Agents"): one test per
// way of creating a session, plus the fields and toggles a session starts with.
import {
  chosenAgentFields,
  CreateSessionRequestSchema,
  DEFAULT_WORKER_AUTOMATION,
  EnsureOrchestratorRequestSchema,
  newSessionApprovalMode,
  FALLBACK_ROLE_AGENT,
  ProjectSettingsSchema,
  projectRoleAgent,
  resolveSessionAgent,
  type RoleAgent,
  SESSION_AUTOMATION_OFF,
  SessionAgentChoiceSchema,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  createWorkerChoice,
  initialSessionAutomation,
  reviewRunChoice,
  sessionAgentFields,
} from './session-agent.js';

const worker: RoleAgent = {
  driver: 'claude-code',
  model: 'opus',
  effort: 'high',
  approvalMode: 'auto',
};
const orchestrator: RoleAgent = {
  driver: 'codex',
  model: 'gpt-5',
  effort: 'medium',
  approvalMode: 'auto_approve',
};
const reviewer: RoleAgent = {
  driver: 'codex',
  model: null,
  effort: null,
  approvalMode: 'auto',
};
const settings = ProjectSettingsSchema.parse({ agents: { worker, orchestrator, reviewer } });

/** Resolves a `POST /api/sessions` body as the controller and the service do. */
function createSession(body: Record<string, unknown>): RoleAgent {
  const parsed = CreateSessionRequestSchema.parse({ name: 'task', ...body });
  return resolveSessionAgent(
    chosenAgentFields(body, parsed),
    projectRoleAgent(settings, parsed.role),
  );
}

describe('the agent resolution table', () => {
  it('POST /api/sessions: the agent fields the raw body holds, for its role', () => {
    // Nothing chosen: the role's agent, whole.
    expect(createSession({})).toEqual(worker);
    expect(createSession({ role: 'orchestrator' })).toEqual(orchestrator);
    expect(createSession({ role: 'reviewer' })).toEqual(reviewer);
    // A chosen value equal to the schema default is still a choice.
    expect(createSession({ approvalMode: 'approve_for_me' })).toEqual({
      ...worker,
      approvalMode: 'approve_for_me',
    });
    // Another driver: the role's model and effort do not follow it.
    expect(createSession({ driver: 'codex' })).toEqual({
      driver: 'codex',
      model: null,
      effort: null,
      approvalMode: 'auto',
    });
    // A null model is "Default", and the effort belongs to the role's model.
    expect(createSession({ model: null })).toEqual({ ...worker, model: null, effort: null });
    expect(createSession({ model: 'sonnet' })).toEqual({
      ...worker,
      model: 'sonnet',
      effort: null,
    });
    expect(createSession({ effort: null })).toEqual({ ...worker, effort: null });
    expect(createSession({ effort: 'low', model: 'opus' })).toEqual({ ...worker, effort: 'low' });
  });

  it('POST /api/projects/:id/orchestrator: the same, for EnsureOrchestratorRequest', () => {
    const ensure = (body: Record<string, unknown>): RoleAgent =>
      resolveSessionAgent(
        chosenAgentFields(body, EnsureOrchestratorRequestSchema.parse(body)),
        projectRoleAgent(settings, 'orchestrator'),
      );
    expect(ensure({})).toEqual(orchestrator);
    expect(ensure({ effort: 'xhigh' })).toEqual({ ...orchestrator, effort: 'xhigh' });
    expect(ensure({ driver: 'fake' })).toEqual({
      driver: 'fake',
      model: null,
      effort: null,
      approvalMode: 'auto_approve',
    });
  });

  it('create_worker: its non-null fields, the approval mode capped by the orchestrator', () => {
    const all = { driver: null, model: null, effort: null, approvalMode: null };
    // Nulls are "not chosen": the worker agent, and the mode of a new session
    // that chose none, never more than the orchestrator's.
    const none = createWorkerChoice(all, 'approve_for_me');
    expect(none).not.toHaveProperty('approvalMode');
    expect(newSessionApprovalMode(none, worker, { sourceMode: 'approve_for_me' })).toBe(
      'approve_for_me',
    );
    expect(newSessionApprovalMode(none, FALLBACK_ROLE_AGENT, { sourceMode: 'auto_approve' })).toBe(
      'auto',
    );
    expect(
      resolveSessionAgent(createWorkerChoice({ ...all, model: 'sonnet' }, 'auto'), worker),
    ).toEqual({
      ...worker,
      model: 'sonnet',
      effort: null,
    });
    // Never more permissive than the orchestrator session.
    expect(createWorkerChoice({ ...all, approvalMode: 'auto_approve' }, 'auto').approvalMode).toBe(
      'auto',
    );
    expect(
      resolveSessionAgent(
        createWorkerChoice({ ...all, driver: 'codex', approvalMode: 'approve_for_me' }, 'auto'),
        worker,
      ),
    ).toEqual({ driver: 'codex', model: null, effort: null, approvalMode: 'approve_for_me' });
  });

  it('a review run: RequestReviewRequest.agent when given, else the reviewer agent', () => {
    const role = projectRoleAgent(settings, 'reviewer');
    expect(resolveSessionAgent(reviewRunChoice(null), role)).toEqual(reviewer);
    expect(
      resolveSessionAgent(
        reviewRunChoice({ driver: 'claude-code', model: 'opus', effort: null }),
        role,
      ),
    ).toEqual({ driver: 'claude-code', model: 'opus', effort: null, approvalMode: 'auto' });
  });

  it('an automation run: Automation.agent, whose open fields follow the worker agent', () => {
    const run = (agent: unknown): RoleAgent =>
      resolveSessionAgent(
        SessionAgentChoiceSchema.parse(agent),
        projectRoleAgent(settings, 'worker'),
      );
    expect(run({})).toEqual(worker);
    expect(run({ model: null })).toEqual({ ...worker, model: null, effort: null });
    expect(run({ approvalMode: 'approve_for_me' })).toEqual({
      ...worker,
      approvalMode: 'approve_for_me',
    });
  });

  it('a session without project gets what it got before project settings', () => {
    const parsed = CreateSessionRequestSchema.parse({ name: 'chat' });
    expect(
      resolveSessionAgent(
        chosenAgentFields({ name: 'chat' }, parsed),
        projectRoleAgent(null, 'worker'),
      ),
    ).toEqual({
      driver: parsed.driver,
      model: parsed.model,
      effort: parsed.effort,
      approvalMode: parsed.approvalMode,
    });
    expect(projectRoleAgent(null, 'orchestrator')).toEqual(FALLBACK_ROLE_AGENT);
  });
});

describe('sessionAgentFields', () => {
  it('writes for a session without project only what it chose, as before', () => {
    expect(sessionAgentFields(FALLBACK_ROLE_AGENT, {}, false)).toEqual({});
    expect(
      sessionAgentFields(
        { ...FALLBACK_ROLE_AGENT, approvalMode: 'auto' },
        { approvalMode: 'auto' },
        false,
      ),
    ).toEqual({ approvalMode: 'auto' });
    expect(
      sessionAgentFields({ ...FALLBACK_ROLE_AGENT, model: 'm', effort: 'low' }, {}, false),
    ).toEqual({ model: 'm', effort: 'low' });
  });

  it("writes a project session's inherited agent", () => {
    expect(sessionAgentFields(worker, {}, true)).toEqual({
      model: 'opus',
      effort: 'high',
      approvalMode: 'auto',
    });
    expect(sessionAgentFields(reviewer, {}, true)).toEqual({ approvalMode: 'auto' });
  });
});

describe('initialSessionAutomation', () => {
  it("starts workers with the project's toggles and other roles with none", () => {
    const toggles = { ...DEFAULT_WORKER_AUTOMATION, autoReview: true, fixCiFailures: false };
    const custom = ProjectSettingsSchema.parse({ workerAutomation: toggles });
    expect(initialSessionAutomation(custom, 'worker')).toEqual(toggles);
    expect(initialSessionAutomation(null, 'worker')).toEqual(DEFAULT_WORKER_AUTOMATION);
    expect(initialSessionAutomation(custom, 'orchestrator')).toEqual(SESSION_AUTOMATION_OFF);
    expect(initialSessionAutomation(custom, 'reviewer')).toEqual(SESSION_AUTOMATION_OFF);
  });
});
