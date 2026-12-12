import { describe, expect, it } from 'vitest';
import {
  AgentSettingsApiErrorSchema,
  applyProjectSettingsPatch,
  checkAgentSettings,
  chosenAgentFields,
  CreateSessionRequestSchema,
  DEFAULT_PROJECT_SETTINGS,
  DEFAULT_WORKER_AUTOMATION,
  type DriverInfo,
  DriverInfoSchema,
  EnsureOrchestratorRequestSchema,
  FALLBACK_ROLE_AGENT,
  ProjectSchema,
  ProjectSettingsPatchSchema,
  ProjectSettingsSchema,
  projectRoleAgent,
  resolveSessionAgent,
  type RoleAgent,
  RoleAgentSchema,
  SessionAgentChoiceSchema,
  UpdateProjectRequestSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const TS = '2026-12-12T09:00:00.000Z';

const CLAUDE: RoleAgent = {
  driver: 'claude-code',
  model: 'opus[1m]',
  effort: 'xhigh',
  approvalMode: 'auto',
};

describe('project settings', () => {
  it('parse a stored {} to every default', () => {
    expect(ProjectSettingsSchema.parse({})).toEqual(DEFAULT_PROJECT_SETTINGS);
    expect(DEFAULT_PROJECT_SETTINGS.agents.worker).toEqual(FALLBACK_ROLE_AGENT);
    expect(DEFAULT_PROJECT_SETTINGS.workerAutomation).toEqual(DEFAULT_WORKER_AUTOMATION);
    expect(ProjectSettingsSchema.parse({ agents: { reviewer: CLAUDE } }).agents).toEqual({
      worker: FALLBACK_ROLE_AGENT,
      orchestrator: FALLBACK_ROLE_AGENT,
      reviewer: CLAUDE,
    });
  });

  it('give a project of an older server the default settings', () => {
    const project = ProjectSchema.parse({
      id: ID,
      name: 'cctf-2',
      repoUrl: 'https://github.com/example/cctf-2.git',
      defaultBranch: 'main',
      branchPrefix: 'orch',
      color: '#7b61ff',
      initial: 'c',
      createdAt: TS,
      updatedAt: TS,
    });
    expect(project.settings).toEqual(DEFAULT_PROJECT_SETTINGS);
    expect(project.defaultBranchAuto).toBe(false);
    expect(ProjectSchema.parse({ ...project, settings: {} }).settings).toEqual(
      DEFAULT_PROJECT_SETTINGS,
    );
  });

  it('gives each parse its own default script lists', () => {
    const first = ProjectSettingsSchema.parse({});
    const second = ProjectSettingsSchema.parse({});
    expect(first.scripts.setup).not.toBe(second.scripts.setup);
    expect(first.scripts.cleanup).not.toBe(second.scripts.cleanup);
  });

  it('gives each parse and each role its own default agent', () => {
    const first = ProjectSettingsSchema.parse({});
    const second = ProjectSettingsSchema.parse({});
    expect(first.agents.worker).not.toBe(second.agents.worker);
    expect(first.agents.orchestrator).not.toBe(second.agents.orchestrator);
    expect(first.agents.reviewer).not.toBe(second.agents.reviewer);
    expect(first.agents.worker).not.toBe(first.agents.orchestrator);
  });

  it('refuse a role agent without its four choices, or with an unknown one', () => {
    expect(RoleAgentSchema.safeParse({ ...CLAUDE, model: null, effort: null }).success).toBe(true);
    expect(RoleAgentSchema.safeParse({ driver: 'codex' }).success).toBe(false);
    expect(RoleAgentSchema.safeParse({ ...CLAUDE, effort: 'max' }).success).toBe(false);
    expect(RoleAgentSchema.safeParse({ ...CLAUDE, approvalMode: 'yolo' }).success).toBe(false);
  });
});

describe('the settings patch', () => {
  it('needs something to change, at every level', () => {
    expect(ProjectSettingsPatchSchema.safeParse({}).success).toBe(false);
    expect(ProjectSettingsPatchSchema.safeParse({ agents: {} }).success).toBe(false);
    expect(ProjectSettingsPatchSchema.safeParse({ scripts: {} }).success).toBe(false);
    expect(ProjectSettingsPatchSchema.safeParse({ workerAutomation: {} }).success).toBe(false);
  });

  it('replaces a role whole, a phase whole, and only the toggles it names', () => {
    const patch = ProjectSettingsPatchSchema.parse({
      agents: { worker: CLAUDE },
      workerAutomation: { autoReview: true },
      scripts: { setup: [{ command: 'pnpm install --frozen-lockfile' }] },
    });
    const after = applyProjectSettingsPatch(ProjectSettingsSchema.parse({}), patch);
    expect(after.agents).toEqual({
      worker: CLAUDE,
      orchestrator: FALLBACK_ROLE_AGENT,
      reviewer: FALLBACK_ROLE_AGENT,
    });
    expect(after.workerAutomation).toEqual({ ...DEFAULT_WORKER_AUTOMATION, autoReview: true });
    expect(after.scripts.setup).toHaveLength(1);
    expect(after.scripts.cleanup).toEqual([]);
    expect(ProjectSettingsSchema.parse(after)).toEqual(after);
  });

  it('goes through PATCH /api/projects/:id, with the default branch rules', () => {
    expect(
      UpdateProjectRequestSchema.safeParse({ settings: { agents: { reviewer: CLAUDE } } }).success,
    ).toBe(true);
    expect(UpdateProjectRequestSchema.safeParse({ defaultBranchAuto: true }).success).toBe(true);
    expect(UpdateProjectRequestSchema.safeParse({ defaultBranch: 'develop' }).success).toBe(true);
    expect(
      UpdateProjectRequestSchema.safeParse({ defaultBranch: 'develop', defaultBranchAuto: false })
        .success,
    ).toBe(true);
    expect(
      UpdateProjectRequestSchema.safeParse({ defaultBranch: 'develop', defaultBranchAuto: true })
        .success,
    ).toBe(false);
    expect(UpdateProjectRequestSchema.safeParse({ settings: {} }).success).toBe(false);
  });
});

describe('resolveSessionAgent', () => {
  it('inherits every field the session left open', () => {
    expect(resolveSessionAgent({}, CLAUDE)).toEqual(CLAUDE);
    expect(resolveSessionAgent({ approvalMode: 'approve_for_me' }, CLAUDE)).toEqual({
      ...CLAUDE,
      approvalMode: 'approve_for_me',
    });
  });

  it('takes a chosen null as the driver default, not as "inherit"', () => {
    expect(resolveSessionAgent({ model: null }, CLAUDE)).toEqual({
      ...CLAUDE,
      model: null,
      effort: null,
    });
    expect(resolveSessionAgent({ effort: null }, CLAUDE)).toEqual({ ...CLAUDE, effort: null });
  });

  it('does not carry a model to another driver, nor an effort to another model', () => {
    expect(resolveSessionAgent({ driver: 'codex' }, CLAUDE)).toEqual({
      driver: 'codex',
      model: null,
      effort: null,
      approvalMode: 'auto',
    });
    expect(resolveSessionAgent({ model: 'sonnet' }, CLAUDE)).toEqual({
      ...CLAUDE,
      model: 'sonnet',
      effort: null,
    });
    expect(resolveSessionAgent({ driver: 'claude-code', model: 'opus[1m]' }, CLAUDE)).toEqual(
      CLAUDE,
    );
    expect(resolveSessionAgent({ model: 'sonnet', effort: 'low' }, CLAUDE).effort).toBe('low');
  });

  it('gives a session without project what it got before project settings', () => {
    expect(resolveSessionAgent({}, projectRoleAgent(null, 'worker'))).toEqual({
      driver: 'fake',
      model: null,
      effort: null,
      approvalMode: 'approve_for_me',
    });
    const settings = ProjectSettingsSchema.parse({ agents: { orchestrator: CLAUDE } });
    expect(projectRoleAgent(settings, 'orchestrator')).toEqual(CLAUDE);
    expect(projectRoleAgent(settings, 'worker')).toEqual(FALLBACK_ROLE_AGENT);
  });

  it('accepts the stored choices of an automation', () => {
    expect(SessionAgentChoiceSchema.parse({})).toEqual({});
    expect(SessionAgentChoiceSchema.parse({ model: null })).toEqual({ model: null });
    expect(SessionAgentChoiceSchema.safeParse({ driver: 'other' }).success).toBe(false);
  });
});

describe('chosenAgentFields', () => {
  it('keeps the fields the raw body names, even null, from a parsed create request', () => {
    const body = { name: 'elf-run', model: null, approvalMode: 'auto' };
    const parsed = CreateSessionRequestSchema.parse(body);
    expect(chosenAgentFields(body, parsed)).toEqual({ model: null, approvalMode: 'auto' });
    expect(
      chosenAgentFields({ name: 'x' }, CreateSessionRequestSchema.parse({ name: 'x' })),
    ).toEqual({});
    const all = {
      name: 'x',
      driver: 'codex',
      model: 'gpt-6',
      effort: 'high',
      approvalMode: 'auto',
    };
    expect(chosenAgentFields(all, CreateSessionRequestSchema.parse(all))).toEqual({
      driver: 'codex',
      model: 'gpt-6',
      effort: 'high',
      approvalMode: 'auto',
    });
  });

  it('works for the orchestrator home, and on a body that is not an object', () => {
    const parsed = EnsureOrchestratorRequestSchema.parse({ driver: 'claude-code' });
    expect(chosenAgentFields({ driver: 'claude-code' }, parsed)).toEqual({ driver: 'claude-code' });
    expect(chosenAgentFields(null, parsed)).toEqual({});
    expect(chosenAgentFields('driver', parsed)).toEqual({});
  });
});

describe('checkAgentSettings', () => {
  const drivers: DriverInfo[] = [
    DriverInfoSchema.parse({ id: 'fake', available: true, reason: null }),
    DriverInfoSchema.parse({
      id: 'claude-code',
      available: true,
      reason: null,
      modelsSource: 'reported',
      models: [
        {
          id: 'opus[1m]',
          label: 'Opus 5.5 (1M context)',
          supportedEfforts: ['low', 'high', 'xhigh'],
        },
        { id: 'haiku', label: 'Haiku 5.5', isDefault: true, supportedEfforts: [] },
      ],
    }),
    DriverInfoSchema.parse({
      id: 'codex',
      available: false,
      reason: 'Not signed in',
      models: [{ id: 'gpt-6', label: 'GPT-6', supportedEfforts: ['medium'] }],
    }),
  ];

  it('accepts a listed model with a supported effort, and defaults', () => {
    expect(checkAgentSettings(CLAUDE, drivers)).toEqual([]);
    expect(
      checkAgentSettings({ driver: 'claude-code', model: null, effort: null }, drivers),
    ).toEqual([]);
    expect(
      checkAgentSettings({ driver: 'fake', model: 'anything', effort: 'low' }, drivers),
    ).toEqual([]);
  });

  it('refuses an unavailable or unlisted driver', () => {
    expect(
      checkAgentSettings({ driver: 'codex', model: null, effort: null }, drivers, 'reviewer'),
    ).toEqual([{ role: 'reviewer', field: 'driver', code: 'driver_unavailable' }]);
    expect(checkAgentSettings(CLAUDE, [])).toEqual([
      { role: null, field: 'driver', code: 'driver_unavailable' },
    ]);
  });

  it('refuses a model a reported list lacks, and an effort the model does not take', () => {
    expect(
      checkAgentSettings({ ...CLAUDE, model: 'opus-9', effort: null }, drivers, 'worker'),
    ).toEqual([{ role: 'worker', field: 'model', code: 'unknown_model' }]);
    expect(checkAgentSettings({ ...CLAUDE, effort: 'medium' }, drivers)).toEqual([
      { role: null, field: 'effort', code: 'unsupported_effort' },
    ]);
    // A null model checks the effort against the driver's default model.
    expect(
      checkAgentSettings({ driver: 'claude-code', model: null, effort: 'low' }, drivers),
    ).toEqual([{ role: null, field: 'effort', code: 'unsupported_effort' }]);
  });

  it('trusts no static list to be complete', () => {
    const available = drivers.map((driver) =>
      driver.id === 'codex' ? { ...driver, available: true } : driver,
    );
    expect(
      checkAgentSettings({ driver: 'codex', model: 'gpt-7', effort: 'high' }, available),
    ).toEqual([]);
    expect(
      checkAgentSettings({ driver: 'codex', model: 'gpt-6', effort: 'high' }, available),
    ).toEqual([{ role: null, field: 'effort', code: 'unsupported_effort' }]);
  });

  it('fills the error body of a refused setting', () => {
    const body = {
      statusCode: 422,
      error: 'Unprocessable Entity',
      message: 'The worker agent is refused',
      code: 'invalid_agent',
      problems: checkAgentSettings({ ...CLAUDE, effort: 'medium' }, drivers, 'worker'),
    };
    expect(AgentSettingsApiErrorSchema.parse(body)).toEqual(body);
    expect(AgentSettingsApiErrorSchema.safeParse({ ...body, problems: [] }).success).toBe(false);
  });
});
