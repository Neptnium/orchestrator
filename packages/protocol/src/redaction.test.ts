import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  EventPayloadSchemas,
  MAX_ATTACHMENT_NAME_LENGTH,
  MAX_MODEL_ID_LENGTH,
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

  it('also replaces a leading end of a secret in text whose beginning is missing', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret-value-1234');
    expect(redactor.redactPartialHead('et-value-1234 is the key')).toBe('[redacted] is the key');
    expect(redactor.redactPartialHead('key synthetic-secret-value-1234 ok')).toBe(
      'key [redacted] ok',
    );
    expect(redactor.redactPartialHead('nothing here')).toBe('nothing here');
    // The whole text is the end of the secret.
    expect(redactor.redactPartialHead('-value-1234')).toBe('[redacted]');
    // An end of the secret that is not at the head is not a missing beginning.
    expect(redactor.redactPartialHead('x et-value-1234')).toBe('x et-value-1234');
  });

  it('leaves three characters or fewer alone at either end, like any short value', () => {
    const redactor = new SecretRedactor();
    redactor.add('synthetic-secret-value-1234');
    expect(redactor.redactPartialHead('234 and so on')).toBe('234 and so on');
    expect(redactor.redactPartialHead('1234 and so on')).toBe('[redacted] and so on');
    expect(redactor.redactPartialTail('key syn')).toBe('key syn');
    expect(redactor.redactPartialTail('key synt')).toBe('key [redacted]');
  });

  it('never treats a whole secret as a partial one, and prefers the longest match', () => {
    const redactor = new SecretRedactor();
    redactor.add('abcd-efgh-abcd');
    // The whole value is redacted as such; what is left has no partial end.
    expect(redactor.redactPartialHead('abcd-efgh-abcd')).toBe('[redacted]');
    expect(redactor.redactPartialTail('abcd-efgh-abcd')).toBe('[redacted]');
    // "abcd" is both an end and a start: the longest end at the head wins.
    expect(redactor.redactPartialHead('efgh-abcd tail')).toBe('[redacted] tail');
    expect(redactor.redactPartialHead('abcd tail')).toBe('[redacted] tail');
  });

  it('does nothing without secrets, and for empty text', () => {
    const redactor = new SecretRedactor();
    expect(redactor.redactPartialHead('abcdef')).toBe('abcdef');
    redactor.add('synthetic-secret-value-1234');
    expect(redactor.redactPartialHead('')).toBe('');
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
    } else if (schema instanceof z.ZodLiteral) {
      for (const value of schema.values) values.add(String(value));
    } else if (schema instanceof z.ZodDiscriminatedUnion) {
      for (const option of schema.options) visit(option as z.ZodType);
    }
  };
  for (const schema of Object.values(EventPayloadSchemas)) visit(schema);
  return [...values];
}

describe('F07: redactEventPayload keeps protocol values (review round 1)', () => {
  const UUID = '0b7c5f0e-6f6e-4b8f-9f5e-2f7f8e1c3a10';
  const ID = 'identifier-equal-to-a-secret';
  const SHA = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';
  const REPLACED = `0a1b2c3${'0'.repeat(33)}`;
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
      attachments: [{ id: UUID, name: 'n', mediaType: 'text/csv', size: 1 }],
      source: {
        kind: 'review_comments',
        pullRequestNumber: 1,
        origin: 'built_in',
        reviewId: UUID,
        commentCount: 1,
      },
    },
    'prompt.cancelled': { commandId: UUID, reason: 'detached' },
    'turn.started': { turnId: ID, commandId: UUID },
    'assistant.delta': { turnId: ID, messageId: ID, text: 't' },
    'reasoning.delta': { turnId: ID, messageId: ID, text: 't' },
    'tool.call': { turnId: ID, toolCallId: ID, name: 'n', title: 't', kind: 'execute', input: 1 },
    'tool.result': {
      turnId: ID,
      toolCallId: ID,
      status: 'completed',
      output: 'o',
      exitCode: 1,
      files: [{ path: '/w/f', added: 1, removed: null }],
    },
    'tool.updated': {
      turnId: ID,
      toolCallId: ID,
      title: 't',
      input: 1,
      command: 'c',
      description: 'd',
      paths: [{ path: '/w/f', line: null }],
    },
    'plan.updated': {
      turnId: ID,
      planId: ID,
      entries: [{ content: 'c', status: 'in_progress', priority: 'medium' }],
      explanation: null,
    },
    'task.started': {
      taskId: ID,
      turnId: ID,
      toolCallId: ID,
      kind: 'workflow',
      title: 't',
      command: null,
      canStop: false,
    },
    'task.updated': { taskId: ID, title: 't', summary: null },
    'task.ended': { taskId: ID, status: 'completed', exitCode: 0, summary: 's', commandId: UUID },
    'files.changed': {
      turnId: ID,
      files: [{ path: 'd/f', change: 'modified', previousPath: 'd/g', added: 1, removed: 0 }],
      totalFiles: 1,
      linesAdded: 1,
      linesRemoved: 0,
    },
    'usage.updated': {
      driver: 'claude-code',
      accountLabel: 'a',
      planLabel: null,
      meters: [
        {
          meterId: ID,
          label: 'l',
          model: null,
          windowSeconds: 1,
          usedPercent: 1,
          resetsAt: '2026-12-10T22:00:00.000Z',
          status: 'exceeded',
        },
      ],
    },
    'branch.created': { branch: 'b', baseBranch: 'm', baseCommit: SHA },
    'branch.pushed': {
      branch: 'b',
      headCommit: SHA,
      previousCommit: null,
      forced: true,
      commitCount: 1,
      commits: [
        { sha: SHA, subject: 's', authoredAt: '2026-12-10T22:00:00.000Z', replaces: REPLACED },
      ],
    },
    'pull_request.requested': {
      requestId: ID,
      turnId: ID,
      toolCallId: ID,
      title: 't',
      body: 'b',
      draft: true,
    },
    'pull_request.linked': {
      commandId: UUID,
      requestId: ID,
      origin: 'detected',
      number: 1,
      title: 't',
      draft: false,
      headRef: 'h',
      baseRef: 'b',
    },
    'pull_request.failed': {
      commandId: UUID,
      requestId: ID,
      code: 'repository_unavailable',
      message: 'm',
    },
    'review.submitted': {
      reviewId: UUID,
      turnId: ID,
      verdict: 'changes_requested',
      summary: 's',
      comments: [{ path: 'd/f', line: 1, body: 'b', severity: 'suggestion' }],
    },
    'worker.spawned': {
      requestId: UUID,
      turnId: ID,
      toolCallId: ID,
      workerSessionId: UUID,
      title: 't',
      driver: 'claude-code',
      model: null,
      effort: 'medium',
      approvalMode: 'approve_for_me',
      branch: 'b',
    },
    'browser.opened': { viewport: { width: 1280, height: 800 } },
    'browser.navigated': {
      url: 'u',
      title: '',
      canGoBack: false,
      canGoForward: true,
      source: 'agent',
    },
    'browser.agent_browsing': { active: true, turnId: ID },
    'browser.closed': { reason: 'crashed' },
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
    redactor.add(SHA);
    redactor.add(REPLACED);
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

describe('redactEventPayload keeps bounded and patterned strings valid (review: PR #8)', () => {
  const UUID = '0b7c5f0e-6f6e-4b8f-9f5e-2f7f8e1c3a10';
  // Eight characters: the shortest secret, so `[redacted]` is longer than it.
  const SECRET = 'S3CRETxy';
  const redactor = new SecretRedactor();
  redactor.add(SECRET);

  it('replaces a media type that contains a secret with application/octet-stream', () => {
    const payload = parseEventPayload('user.message', {
      commandId: UUID,
      text: 't',
      attachments: [
        { id: UUID, name: 'a.bin', mediaType: `application/x-${SECRET.toLowerCase()}`, size: 1 },
        { id: UUID, name: 'b.csv', mediaType: 'text/csv', size: 1 },
      ],
    });
    const lower = new SecretRedactor();
    lower.add(SECRET.toLowerCase());
    const redacted = lower.redactEventPayload('user.message', payload);
    expect(redacted.attachments?.map((a) => a.mediaType)).toEqual([
      'application/octet-stream',
      'text/csv',
    ]);
    expect(JSON.stringify(redacted)).not.toContain(SECRET.toLowerCase());
    expect(() => parseEventPayload('user.message', redacted)).not.toThrow();
  });

  it('cuts a redacted attachment name back to its limit', () => {
    const name = `${'a'.repeat(MAX_ATTACHMENT_NAME_LENGTH - SECRET.length)}${SECRET}`;
    const payload = parseEventPayload('user.message', {
      commandId: UUID,
      text: 't',
      attachments: [{ id: UUID, name, mediaType: 'text/plain', size: 1 }],
    });
    const redacted = redactor.redactEventPayload('user.message', payload);
    const kept = redacted.attachments?.[0]?.name ?? '';
    expect(kept).not.toContain(SECRET);
    expect(kept.length).toBeLessThanOrEqual(MAX_ATTACHMENT_NAME_LENGTH);
    expect(() => parseEventPayload('user.message', redacted)).not.toThrow();
  });

  it('cuts redacted model ids and labels back to their limits', () => {
    const long = `${'m'.repeat(MAX_MODEL_ID_LENGTH - SECRET.length)}${SECRET}`;
    const models = parseEventPayload('agent.models', {
      driver: 'codex',
      models: [{ id: long, label: long }],
      currentModelId: long,
    });
    const redacted = redactor.redactEventPayload('agent.models', models);
    expect(JSON.stringify(redacted)).not.toContain(SECRET);
    expect(() => parseEventPayload('agent.models', redacted)).not.toThrow();
    const configured = parseEventPayload('session.configured', {
      commandId: UUID,
      model: long,
      effort: null,
      approvalMode: 'auto',
    });
    const redactedConfig = redactor.redactEventPayload('session.configured', configured);
    expect(redactedConfig.model).not.toContain(SECRET);
    expect(() => parseEventPayload('session.configured', redactedConfig)).not.toThrow();
  });

  it('never cuts a surrogate pair in half', () => {
    // Redacted, the name is two code units over the limit and the cut falls
    // between the two halves of the final emoji.
    const name = `${SECRET}${'a'.repeat(MAX_ATTACHMENT_NAME_LENGTH - SECRET.length - 3)}😀`;
    expect(name.length).toBe(MAX_ATTACHMENT_NAME_LENGTH - 1);
    expect(REDACTED.length + name.length - SECRET.length).toBe(MAX_ATTACHMENT_NAME_LENGTH + 1);
    const payload = parseEventPayload('user.message', {
      commandId: UUID,
      text: 't',
      attachments: [{ id: UUID, name, mediaType: 'text/plain', size: 1 }],
    });
    const kept = redactor.redactEventPayload('user.message', payload).attachments?.[0]?.name ?? '';
    expect(kept.length).toBeLessThanOrEqual(MAX_ATTACHMENT_NAME_LENGTH);
    expect(kept).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(kept).not.toMatch(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});
