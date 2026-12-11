import { describe, expect, it } from 'vitest';
import {
  AGENT_DRIVER_IDS,
  AGENT_DRIVER_LABELS,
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
      description: 'Runs safe tools, asks for the rest',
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
