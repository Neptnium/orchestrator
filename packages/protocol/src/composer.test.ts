import { describe, expect, it } from 'vitest';
import {
  AGENT_DRIVER_IDS,
  AGENT_DRIVER_LABELS,
  AGENT_DRIVER_OPTIONS,
  AGENT_OPTION_NAMES,
  agentOptionsForModel,
  agentOptionsProblem,
  completeModelOptions,
  hasFixedAutoCompactWindow,
  modelOptions,
  refusedAgentOptions,
  AgentOptionsPatchSchema,
  AgentOptionsSchema,
  applyAgentOptionsPatch,
  AUTO_COMPACT_WINDOW_TOKENS,
  CreateSessionRequestSchema,
  normalizeAgentOptions,
  SessionSummarySchema,
  AGENT_EFFORT_LABELS,
  AGENT_EFFORTS,
  AgentModelSchema,
  APPROVAL_MODE_INFO,
  APPROVAL_MODES,
  AttachmentRefSchema,
  DriverInfoSchema,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_PROMPT,
  parseEventPayload,
  parseServerMessage,
  PromptRequestSchema,
  RunnerCommandSchema,
  SessionConfigRequestSchema,
  SessionListQuerySchema,
  UpdateSessionRequestSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const ID2 = '3b4f6a1d-0000-4000-8000-000000000001';
const attachment = { id: ID2, name: 'trace.csv', mediaType: 'text/csv', size: 2048 };

describe('agent settings', () => {
  it('labels every effort, approval mode and driver', () => {
    expect(Object.keys(AGENT_EFFORT_LABELS)).toEqual([...AGENT_EFFORTS]);
    expect(Object.keys(APPROVAL_MODE_INFO)).toEqual([...APPROVAL_MODES]);
    expect(APPROVAL_MODE_INFO.auto).toEqual({
      label: 'Auto',
      description: 'Edits run; commands, deletions and network ask you',
    });
    expect(Object.keys(AGENT_DRIVER_LABELS).sort()).toEqual([...AGENT_DRIVER_IDS].sort());
  });

  it('parses a model with defaults and rejects bad ones', () => {
    expect(AgentModelSchema.parse({ id: 'opus', label: 'Opus 5.5' })).toEqual({
      id: 'opus',
      label: 'Opus 5.5',
      isDefault: false,
      supportedEfforts: [],
    });
    expect(AgentModelSchema.safeParse({ id: ' ', label: 'x' }).success).toBe(false);
    expect(
      AgentModelSchema.safeParse({ id: 'm', label: 'x', supportedEfforts: ['max'] }).success,
    ).toBe(false);
  });

  it('defaults the driver catalog to an empty static list', () => {
    expect(DriverInfoSchema.parse({ id: 'codex', available: true, reason: null })).toEqual({
      id: 'codex',
      available: true,
      reason: null,
      models: [],
      modelsSource: 'static',
    });
    expect(
      DriverInfoSchema.safeParse({
        id: 'codex',
        available: true,
        reason: null,
        modelsSource: 'runner',
      }).success,
    ).toBe(false);
  });
});

describe('attachments', () => {
  it('validates references', () => {
    expect(AttachmentRefSchema.parse(attachment)).toEqual(attachment);
    const invalid = [
      { ...attachment, id: 'x' },
      { ...attachment, name: '' },
      { ...attachment, name: '../etc/passwd' },
      { ...attachment, name: 'a\\b' },
      { ...attachment, mediaType: 'text' },
      { ...attachment, mediaType: 'Text/CSV' },
      { ...attachment, mediaType: 'text/csv; charset=utf-8' },
      { ...attachment, size: -1 },
      { ...attachment, size: MAX_ATTACHMENT_BYTES + 1 },
    ];
    for (const value of invalid) expect(AttachmentRefSchema.safeParse(value).success).toBe(false);
  });

  it('carries references on prompts and user messages, absent meaning none', () => {
    expect(PromptRequestSchema.parse({ text: 'hi', attachmentIds: [ID2] }).attachmentIds).toEqual([
      ID2,
    ]);
    expect(PromptRequestSchema.safeParse({ text: 'hi', attachmentIds: [ID2, ID2] }).success).toBe(
      false,
    );
    const tooMany = Array.from({ length: MAX_ATTACHMENTS_PER_PROMPT + 1 }, () => ID2);
    expect(PromptRequestSchema.safeParse({ text: 'hi', attachmentIds: tooMany }).success).toBe(
      false,
    );
    expect(PromptRequestSchema.safeParse({ text: ' ', attachmentIds: [ID2] }).success).toBe(false);
    const message = parseEventPayload('user.message', {
      commandId: ID,
      text: 'hi',
      attachments: [attachment],
    });
    expect(message.attachments).toEqual([attachment]);
    expect(parseEventPayload('user.message', { commandId: ID, text: 'hi' })).not.toHaveProperty(
      'attachments',
    );
  });
});

describe('session requests', () => {
  it('updates title, pin and archive, at least one', () => {
    expect(UpdateSessionRequestSchema.parse({ title: '  New title ' })).toEqual({
      title: 'New title',
    });
    expect(UpdateSessionRequestSchema.parse({ title: null })).toEqual({ title: null });
    expect(UpdateSessionRequestSchema.parse({ pinned: true, archived: false })).toEqual({
      pinned: true,
      archived: false,
    });
    expect(UpdateSessionRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateSessionRequestSchema.safeParse({ title: '' }).success).toBe(false);
    expect(UpdateSessionRequestSchema.safeParse({ pinned: 'yes' }).success).toBe(false);
  });

  it('changes agent settings, at least one; null resets to the default', () => {
    expect(SessionConfigRequestSchema.parse({ model: null })).toEqual({ model: null });
    expect(SessionConfigRequestSchema.parse({ effort: 'xhigh', approvalMode: 'auto' })).toEqual({
      effort: 'xhigh',
      approvalMode: 'auto',
    });
    expect(SessionConfigRequestSchema.safeParse({}).success).toBe(false);
    expect(SessionConfigRequestSchema.safeParse({ effort: 'default' }).success).toBe(false);
    expect(SessionConfigRequestSchema.safeParse({ approvalMode: 'yolo' }).success).toBe(false);
    expect(SessionConfigRequestSchema.safeParse({ driver: 'codex' }).success).toBe(false);
  });

  it('filters the session list by project scope and archive flag', () => {
    expect(SessionListQuerySchema.parse({})).toEqual({ archived: false });
    expect(SessionListQuerySchema.parse({ projectId: 'none', archived: 'true' })).toEqual({
      projectId: 'none',
      archived: true,
    });
    expect(SessionListQuerySchema.parse({ projectId: ID, archived: 'false' })).toEqual({
      projectId: ID,
      archived: false,
    });
    expect(SessionListQuerySchema.safeParse({ archived: 'maybe' }).success).toBe(false);
    expect(SessionListQuerySchema.safeParse({ projectId: 'other' }).success).toBe(false);
  });
});

describe('runner commands for the composer', () => {
  const base = { commandId: ID2, sessionId: ID };

  it('carries agent settings on attach and attachments on prompts', () => {
    const attach = RunnerCommandSchema.parse({
      ...base,
      kind: 'session.attach',
      name: 'n',
      driver: 'claude-code',
      repoUrl: null,
      nextSeq: 2,
      model: 'opus',
      effort: null,
      approvalMode: 'auto',
    });
    expect(attach).toMatchObject({ model: 'opus', effort: null, approvalMode: 'auto' });
    const prompt = RunnerCommandSchema.parse({
      ...base,
      kind: 'session.prompt',
      text: 'hi',
      attachments: [attachment],
    });
    expect(prompt).toMatchObject({ attachments: [attachment] });
  });

  it('validates configure and cancel_prompt', () => {
    const configure = { ...base, kind: 'session.configure' };
    expect(RunnerCommandSchema.parse(configure)).toEqual(configure);
    expect(RunnerCommandSchema.safeParse({ ...configure, effort: 'extreme' }).success).toBe(false);
    expect(RunnerCommandSchema.safeParse({ ...base, kind: 'session.cancel_prompt' }).success).toBe(
      false,
    );
    const cancel = { ...base, kind: 'session.cancel_prompt', promptCommandId: ID };
    expect(parseServerMessage(JSON.stringify({ type: 'command', command: cancel }))).toEqual({
      type: 'command',
      command: cancel,
    });
  });
});

describe('composer events', () => {
  it('records configuration changes, model reports and cancelled prompts', () => {
    expect(
      parseEventPayload('session.configured', {
        commandId: ID,
        model: null,
        effort: null,
        approvalMode: 'auto_approve',
      }).approvalMode,
    ).toBe('auto_approve');
    expect(() =>
      parseEventPayload('session.configured', { commandId: ID, model: null, effort: null }),
    ).toThrow();
    const models = parseEventPayload('agent.models', {
      driver: 'codex',
      models: [{ id: 'gpt-x', label: 'GPT X' }],
      currentModelId: null,
    });
    expect(models.models[0]).toEqual({
      id: 'gpt-x',
      label: 'GPT X',
      isDefault: false,
      supportedEfforts: [],
    });
    expect(parseEventPayload('prompt.cancelled', { commandId: ID, reason: 'user' }).reason).toBe(
      'user',
    );
    expect(() =>
      parseEventPayload('prompt.cancelled', { commandId: ID, reason: 'timeout' }),
    ).toThrow();
    expect(parseEventPayload('turn.started', { turnId: 't' })).toEqual({ turnId: 't' });
    expect(
      parseEventPayload('permission.resolved', {
        turnId: 't',
        requestId: 'p',
        decision: 'allow',
        optionId: 'yes',
        source: 'approval_mode',
      }).source,
    ).toBe('approval_mode');
  });
});

describe('agent options', () => {
  const opus = AgentModelSchema.parse({
    id: 'opus',
    label: 'Opus 5.5',
    supportedOptions: {
      fastMode: true,
      ultracode: true,
      autoCompactWindows: ['200k', '500k', '1m'],
    },
  });
  // Known to take none, as a probe or a session that selected it says it.
  const haiku = AgentModelSchema.parse({
    id: 'haiku',
    label: 'Haiku 4.5',
    supportedOptions: { fastMode: false, ultracode: false, autoCompactWindows: [] },
  });
  // Listed, but nothing was read from the agent about it.
  const unread = AgentModelSchema.parse({ id: 'sonnet', label: 'Sonnet 5.6' });

  it('keeps only options that are on, and patches them', () => {
    expect(normalizeAgentOptions({ fastMode: false, ultracode: true })).toEqual({
      ultracode: true,
    });
    expect(normalizeAgentOptions(undefined)).toEqual({});
    const on = applyAgentOptionsPatch({}, { fastMode: true, autoCompactWindow: '500k' });
    expect(on).toEqual({ fastMode: true, autoCompactWindow: '500k' });
    expect(applyAgentOptionsPatch(on, { autoCompactWindow: null })).toEqual({ fastMode: true });
    expect(applyAgentOptionsPatch(on, { fastMode: false })).toEqual({ autoCompactWindow: '500k' });
    expect(AUTO_COMPACT_WINDOW_TOKENS['1m']).toBe(1_000_000);
  });

  it('refuses an empty patch and unknown windows', () => {
    expect(() => AgentOptionsPatchSchema.parse({})).toThrow();
    expect(() => AgentOptionsSchema.parse({ autoCompactWindow: '2m' })).toThrow();
    expect(AgentOptionsPatchSchema.parse({ autoCompactWindow: null })).toEqual({
      autoCompactWindow: null,
    });
  });

  it('accepts only what the driver and the model advertise', () => {
    expect(
      agentOptionsProblem('claude-code', opus, { fastMode: true, ultracode: true }),
    ).toBeNull();
    expect(agentOptionsProblem('claude-code', opus, { autoCompactWindow: '1m' })).toBeNull();
    expect(agentOptionsProblem('claude-code', haiku, { fastMode: true })).toBe(
      'Haiku 4.5 does not take fast mode',
    );
    expect(agentOptionsProblem('claude-code', haiku, { autoCompactWindow: '200k' })).toBe(
      'Haiku 4.5 does not take auto-compact window 200k',
    );
    // Options that are off always pass, so a session can go back to the defaults.
    expect(agentOptionsProblem('claude-code', haiku, { fastMode: false })).toBeNull();
    // Unknown model: only the driver is checked, the runner refuses the rest.
    expect(agentOptionsProblem('claude-code', undefined, { ultracode: true })).toBeNull();
    expect(agentOptionsProblem('codex', undefined, { ultracode: true })).toBe(
      'Codex has no ultracode',
    );
    expect(agentOptionsProblem('aider', undefined, { fastMode: true })).toBe(
      'Aider has no fast mode',
    );
    expect(Object.keys(AGENT_DRIVER_OPTIONS).sort()).toEqual([...AGENT_DRIVER_IDS].sort());
    expect(AGENT_DRIVER_OPTIONS['claude-code']).toEqual(AGENT_OPTION_NAMES);
  });

  it("offers the driver's table for what a catalog entry does not say", () => {
    const all = { fastMode: true, ultracode: true, autoCompactWindows: ['200k', '500k', '1m'] };
    // No entry (an account that was never probed) and an entry that says
    // nothing: everything Claude Code can apply, rather than nothing.
    expect(modelOptions('claude-code', undefined)).toEqual(all);
    expect(modelOptions('claude-code', unread)).toEqual(all);
    expect(agentOptionsProblem('claude-code', unread, { fastMode: true })).toBeNull();
    // What the entry says wins, field by field: an entry stored by an older
    // version names the windows only, and the two switches stay offered.
    expect(
      modelOptions('claude-code', { supportedOptions: { autoCompactWindows: ['200k'] } }),
    ).toEqual({ fastMode: true, ultracode: true, autoCompactWindows: ['200k'] });
    expect(modelOptions('claude-code', haiku)).toEqual({
      fastMode: false,
      ultracode: false,
      autoCompactWindows: [],
    });
    // Never more than the driver applies, whatever an entry claims.
    expect(modelOptions('codex', undefined)).toEqual({
      fastMode: true,
      ultracode: false,
      autoCompactWindows: [],
    });
    expect(modelOptions('codex', opus)).toEqual(modelOptions('codex', undefined));
    expect(modelOptions('codex', { supportedOptions: { fastMode: false } }).fastMode).toBe(false);
    expect(modelOptions('gemini-cli', opus)).toEqual({
      fastMode: false,
      ultracode: false,
      autoCompactWindows: [],
    });
  });

  it('keeps the fixed auto-compact window of Haiku and Opus 4.5 when nothing was read about them', () => {
    // As a vendor's API lists them for an API-key account: no `supportedOptions`.
    const listed = [
      AgentModelSchema.parse({ id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' }),
      AgentModelSchema.parse({ id: 'claude-opus-4-5-20251101', label: 'Claude Opus 4.5' }),
      // Named by its label only (the picker's row `haiku`).
      AgentModelSchema.parse({ id: 'haiku', label: 'Haiku 5.5' }),
    ];
    for (const model of listed) {
      // The window is Claude Code's own; the two switches are still not known.
      expect(modelOptions('claude-code', model)).toEqual({
        fastMode: true,
        ultracode: true,
        autoCompactWindows: [],
      });
      expect(agentOptionsProblem('claude-code', model, { autoCompactWindow: '500k' })).toBe(
        `${model.label} does not take auto-compact window 500k`,
      );
      expect(agentOptionsForModel('claude-code', model, { autoCompactWindow: '500k' })).toEqual({});
    }
    expect(
      hasFixedAutoCompactWindow('claude-code', { id: 'claude-opus-4-8', label: 'Opus 4.8' }),
    ).toBe(false);
    // Another driver's rule is its own: the fake driver takes every window.
    expect(modelOptions('fake', { id: 'haiku', label: 'Haiku' }).autoCompactWindows).toHaveLength(
      3,
    );
    // What an agent said wins over the rule.
    expect(
      modelOptions('claude-code', {
        id: 'haiku',
        label: 'Haiku 5.5',
        supportedOptions: { autoCompactWindows: ['200k'] },
      }).autoCompactWindows,
    ).toEqual(['200k']);
  });

  it('drops on a model change the options the new model does not take, and names them', () => {
    const on = { fastMode: true, ultracode: true, autoCompactWindow: '500k' as const };
    expect(agentOptionsForModel('claude-code', opus, on)).toEqual(on);
    expect(agentOptionsForModel('claude-code', haiku, on)).toEqual({});
    expect(agentOptionsForModel('claude-code', unread, on)).toEqual(on);
    expect(agentOptionsForModel('codex', undefined, on)).toEqual({ fastMode: true });
    expect(refusedAgentOptions('claude-code', haiku, on)).toEqual([
      'fastMode',
      'ultracode',
      'autoCompactWindow',
    ]);
    expect(refusedAgentOptions('codex', undefined, on)).toEqual(['ultracode', 'autoCompactWindow']);
    expect(refusedAgentOptions('claude-code', opus, on)).toEqual([]);
    // Off is never refused.
    expect(refusedAgentOptions('claude-code', haiku, { fastMode: false })).toEqual([]);
  });

  it("completes a session's answer with the account's, field by field", () => {
    const session = { autoCompactWindows: ['200k' as const] };
    const account = { fastMode: true, ultracode: false, autoCompactWindows: [] };
    expect(completeModelOptions(session, account)).toEqual({
      fastMode: true,
      ultracode: false,
      autoCompactWindows: ['200k'],
    });
    expect(completeModelOptions({ fastMode: false }, account)?.fastMode).toBe(false);
    expect(completeModelOptions(undefined, account)).toBe(account);
    expect(completeModelOptions(session, undefined)).toBe(session);
    expect(completeModelOptions(undefined, undefined)).toBeUndefined();
  });

  it('travels on create, config, attach, configure and the configured event', () => {
    expect(CreateSessionRequestSchema.parse({ name: 'x' }).agentOptions).toBeUndefined();
    expect(
      CreateSessionRequestSchema.parse({ name: 'x', agentOptions: { fastMode: true } })
        .agentOptions,
    ).toEqual({ fastMode: true });
    expect(SessionConfigRequestSchema.parse({ agentOptions: { ultracode: false } })).toEqual({
      agentOptions: { ultracode: false },
    });
    expect(() => SessionConfigRequestSchema.parse({ agentOptions: {} })).toThrow();
    const configure = RunnerCommandSchema.parse({
      commandId: ID2,
      sessionId: ID,
      kind: 'session.configure',
      agentOptions: { autoCompactWindow: '200k' },
    });
    expect(configure.kind === 'session.configure' && configure.agentOptions).toEqual({
      autoCompactWindow: '200k',
    });
    expect(
      parseEventPayload('session.configured', {
        commandId: ID,
        model: null,
        effort: null,
        approvalMode: 'auto',
        agentOptions: { fastMode: true },
      }).agentOptions,
    ).toEqual({ fastMode: true });
    expect(
      parseEventPayload('session.created', {
        name: 'x',
        repoUrl: null,
        driver: 'claude-code',
        sandboxId: ID,
      }).agentOptions,
    ).toBeUndefined();
    expect(SessionSummarySchema.shape.agentOptions.parse(undefined)).toBeUndefined();
  });

  it('parses catalogs without supportedOptions (older runners and stored catalogs)', () => {
    expect(unread.supportedOptions).toBeUndefined();
    expect(opus.supportedOptions?.autoCompactWindows).toEqual(['200k', '500k', '1m']);
  });
});
