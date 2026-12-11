import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  EventPayloadSchemas,
  parseEventPayload,
  REDACTED,
  SecretRedactor,
  SESSION_EVENT_TYPES,
  type SessionEventType,
} from './index.js';

describe('F07: SecretRedactor', () => {
  it('replaces every known secret value in text', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret-value-1');
    redactor.add('another-synthetic-secret');
    expect(
      redactor.redact(
        'a synthetic-secret-value-1 b another-synthetic-secret c synthetic-secret-value-1',
      ),
    ).toBe(`a ${REDACTED} b ${REDACTED} c ${REDACTED}`);
  });

  it('ignores values too short to be secrets, and empty input', () => {
    const redactor = new SecretRedactor();
    redactor.add('short');
    redactor.add('');
    redactor.add(undefined);
    expect(redactor.redact('short text')).toBe('short text');
  });

  it('redacts deeply inside objects and arrays without changing other values', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret-value-2');
    const value = {
      text: 'token=synthetic-secret-value-2',
      nested: [{ output: 'synthetic-secret-value-2' }, 3, null, true],
      untouched: 'fine',
    };
    expect(redactor.redactDeep(value)).toEqual({
      text: `token=${REDACTED}`,
      nested: [{ output: REDACTED }, 3, null, true],
      untouched: 'fine',
    });
    expect(value.text).toBe('token=synthetic-secret-value-2');
  });

  it('prefers the longest value when secrets overlap', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret');
    redactor.add('synthetic-secret-longer');
    expect(redactor.redact('x synthetic-secret-longer y')).toBe(`x ${REDACTED} y`);
  });

  it('redacts a secret inside JSON text, where quotes and backslashes are escaped', () => {
    const redactor = new SecretRedactor();
    const secret = 'pa"ss\\word-with-escapes';
    redactor.add(secret);
    const json = JSON.stringify({ msg: `login failed for ${secret}` });
    const redacted = redactor.redact(json);
    expect(redacted).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(JSON.parse(redacted)).toEqual({ msg: 'login failed for [redacted]' });
  });

  it('also replaces a trailing start of a secret in text that is still arriving', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret-value-1234');
    expect(redactor.redactPartialTail('key synthetic-secr')).toBe('key [redacted]');
    expect(redactor.redactPartialTail('key synthetic-secret-value-1234 ok')).toBe(
      'key [redacted] ok',
    );
    expect(redactor.redactPartialTail('nothing here')).toBe('nothing here');
  });
});

// Every enum value used by an event payload schema.
function enumValues(): string[] {
  const values = new Set<string>();
  const visit = (schema: z.ZodType): void => {
    if (schema instanceof z.ZodEnum) {
      for (const option of schema.options) values.add(String(option));
    } else if (
      schema instanceof z.ZodNullable ||
      schema instanceof z.ZodOptional ||
      schema instanceof z.ZodDefault
    ) {
      visit(schema.unwrap() as z.ZodType);
    } else if (schema instanceof z.ZodObject) {
      for (const field of Object.values(schema.shape)) visit(field as z.ZodType);
    } else if (schema instanceof z.ZodArray) {
      visit(schema.element as z.ZodType);
    }
  };
  for (const schema of Object.values(EventPayloadSchemas)) visit(schema);
  return [...values];
}

describe('F07: redactEventPayload keeps protocol values (review round 1)', () => {
  const UUID = '0b7c5f0e-6f6e-4b8f-9f5e-2f7f8e1c3a10';
  const ID = 'identifier-equal-to-a-secret';
  // One valid payload per event type, using the longest enum values.
  const samples: Record<SessionEventType, unknown> = {
    'session.created': { name: 'n', repoUrl: null, driver: 'claude-code', sandboxId: UUID },
    'session.ready': { workdir: '/w', driver: 'claude-code', runnerVersion: '1' },
    'session.configured': {
      commandId: UUID,
      model: 'm',
      effort: 'medium',
      approvalMode: 'approve_for_me',
    },
    'agent.models': {
      driver: 'claude-code',
      models: [{ id: 'm', label: 'l', isDefault: true, supportedEfforts: ['medium'] }],
      currentModelId: null,
    },
    'workspace.cloning': { repoUrl: 'https://example.com/r.git' },
    'workspace.ready': { path: '/w', repoUrl: null, commit: null },
    'user.message': {
      commandId: UUID,
      text: 't',
      attachments: [{ id: UUID, name: 'n', mediaType: 'application/vnd.secret-type', size: 1 }],
    },
    'prompt.cancelled': { commandId: UUID, reason: 'detached' },
    'turn.started': { turnId: ID, commandId: UUID },
    'assistant.delta': { turnId: ID, messageId: ID, text: 't' },
    'reasoning.delta': { turnId: ID, messageId: ID, text: 't' },
    'tool.call': { turnId: ID, toolCallId: ID, name: 'n', title: 't', kind: 'execute', input: 1 },
    'tool.result': { turnId: ID, toolCallId: ID, status: 'completed', output: 'o' },
    'permission.requested': {
      turnId: ID,
      requestId: ID,
      toolCallId: ID,
      title: 't',
      description: null,
      options: [
        { optionId: ID, label: 'l', kind: 'allow_always' },
        { optionId: 'o', label: 'l', kind: 'reject_always' },
      ],
    },
    'permission.resolved': {
      turnId: ID,
      requestId: ID,
      decision: 'allow',
      optionId: ID,
      source: 'approval_mode',
    },
    'turn.completed': { turnId: ID, stopReason: 'max_tokens', usage: null },
    'agent.error': { turnId: ID, message: 'm', code: null, fatal: false },
    'session.detached': { reason: 'r' },
    'session.history_incomplete': { reason: 'forced_stop', lastStoredSeq: 0, message: 'm' },
    'session.stopped': { reason: 'shutdown' },
    'session.crashed': {
      reason: 'container_missing',
      exitCode: null,
      oomKilled: false,
      message: 'm',
    },
    'session.failed': { reason: 'provision_failed', message: 'm' },
  };

  it('leaves enum values and identifiers equal to secrets unchanged, for every event type', () => {
    const redactor = new SecretRedactor();
    for (const value of enumValues()) redactor.add(value);
    redactor.add(UUID);
    redactor.add(ID);
    redactor.add('application/vnd.secret-type');
    for (const type of SESSION_EVENT_TYPES) {
      const payload = parseEventPayload(type, samples[type]);
      const redacted = redactor.redactEventPayload(type, payload);
      expect(parseEventPayload(type, redacted)).toEqual(payload);
    }
  });

  it('redacts free-form text, and arbitrary JSON whatever its keys', () => {
    const redactor = new SecretRedactor();
    redactor.add('completed');
    const payload = parseEventPayload('tool.call', {
      turnId: 'completed',
      toolCallId: 'call-completed',
      name: 'Bash completed',
      title: 'completed',
      kind: 'execute',
      input: { stepId: 'completed', list: ['x completed', 2] },
    });
    expect(redactor.redactEventPayload('tool.call', payload)).toEqual({
      turnId: 'completed',
      toolCallId: 'call-completed',
      name: `Bash ${REDACTED}`,
      title: REDACTED,
      kind: 'execute',
      input: { stepId: REDACTED, list: [`x ${REDACTED}`, 2] },
    });
    expect(payload.title).toBe('completed');
  });

  it('redacts property names in arbitrary JSON, and keeps schema field names', () => {
    const redactor = new SecretRedactor();
    redactor.add('description');
    const call = parseEventPayload('tool.call', {
      turnId: 't',
      toolCallId: 'c',
      name: 'n',
      title: 't',
      kind: 'other',
      input: { description: 'x', nested: [{ 'my-description': 1 }] },
    });
    expect(redactor.redactEventPayload('tool.call', call).input).toEqual({
      [REDACTED]: 'x',
      nested: [{ [`my-${REDACTED}`]: 1 }],
    });
    const requested = parseEventPayload('permission.requested', {
      turnId: 't',
      requestId: 'r',
      toolCallId: null,
      title: 't',
      description: 'a description',
      options: [{ optionId: 'o', label: 'l', kind: 'allow_once' }],
    });
    expect(redactor.redactEventPayload('permission.requested', requested)).toEqual({
      ...requested,
      description: `a ${REDACTED}`,
    });
  });
});
