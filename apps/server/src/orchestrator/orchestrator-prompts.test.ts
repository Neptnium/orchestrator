import { ConflictException } from '@nestjs/common';
import {
  MAX_PROMPT_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
  ORCHESTRATOR_REQUEST_REPLAY_MS,
  PROMPT_SOURCE_KINDS,
  type PromptSource,
  RUNNER_CAPABILITIES,
  WORKER_WAITING_REASONS,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { secrets } from '../common/secrets.js';
import {
  isOrchestratorPromptSource,
  ORCHESTRATOR_PROMPTS_CAPABILITY,
  workerWaitingText,
} from './orchestrator-prompts.js';
import {
  ORCHESTRATOR_SESSION_INDEX,
  OrchestratorSessionExistsError,
  rethrowOrchestratorConflict,
} from './orchestrator-session.js';
import {
  ORCHESTRATOR_REQUEST_RETENTION_MS,
  toolFailure,
  workerNameFromTitle,
} from './orchestrator-tools.service.js';
import { NoWorkerWaitNotifications } from './worker-notifications.js';

const id = '01900000-0000-7000-8000-000000002e71';

describe('orchestrator prompt sources', () => {
  it('needs the capability for the two orchestrator sources only', () => {
    expect(RUNNER_CAPABILITIES).toContain(ORCHESTRATOR_PROMPTS_CAPABILITY);
    const needing = PROMPT_SOURCE_KINDS.filter((kind) =>
      isOrchestratorPromptSource({ kind } as PromptSource),
    );
    expect(needing).toEqual(['orchestrator', 'worker_waiting']);
    // A prompt the user typed has no source.
    expect(isOrchestratorPromptSource(undefined)).toBe(false);
  });

  it('writes a notice that names the worker by title and id, within a prompt', () => {
    const title = 't'.repeat(MAX_SESSION_TITLE_LENGTH);
    for (const reason of WORKER_WAITING_REASONS) {
      const text = workerWaitingText(reason, title, id);
      expect(text).toContain(title);
      expect(text).toContain(id);
      expect(text.length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
    }
    expect(workerWaitingText('needs_input', 'speed-trap', id)).toContain('Only the user');
    expect(workerWaitingText('idle', 'speed-trap', id)).toContain('read_worker_output');
    expect(workerWaitingText('failed', 'speed-trap', id)).toContain('failed');
  });
});

describe('workerNameFromTitle', () => {
  it('keeps a short title and cuts a long one to the length of a name', () => {
    expect(workerNameFromTitle('Fix login (v2)')).toBe('Fix login (v2)');
    expect(workerNameFromTitle('x'.repeat(200))).toBe('x'.repeat(MAX_SESSION_NAME_LENGTH));
    expect(workerNameFromTitle(`${'x'.repeat(MAX_SESSION_NAME_LENGTH - 1)} tail`)).toBe(
      'x'.repeat(MAX_SESSION_NAME_LENGTH - 1),
    );
  });

  it('never ends on half of a surrogate pair', () => {
    const name = workerNameFromTitle(`${'x'.repeat(MAX_SESSION_NAME_LENGTH - 1)}🎄 tree`);
    expect(name).toBe('x'.repeat(MAX_SESSION_NAME_LENGTH - 1));
    expect(/[\ud800-\udbff]$/.test(name)).toBe(false);
    expect(workerNameFromTitle('🎄')).toBe('🎄');
  });
});

describe('tool errors', () => {
  it('cuts a message to the protocol length and keeps the code', () => {
    const failure = toolFailure('invalid_request', 'm'.repeat(5000));
    expect(failure).toMatchObject({ status: 'error', error: { code: 'invalid_request' } });
    expect(failure.status === 'error' ? failure.error.message.length : 0).toBe(1000);
    expect(toolFailure('busy')).toMatchObject({ error: { code: 'busy' } });
  });

  it('never carries a known secret value', () => {
    const secret = 'orchestrator-tool-error-secret-fixture';
    secrets.add(secret);
    const failure = toolFailure('invalid_request', `Refused: ${secret}`);
    expect(failure).toMatchObject({ error: { message: 'Refused: [redacted]' } });
  });

  it('keeps answers at least as long as the protocol asks', () => {
    expect(ORCHESTRATOR_REQUEST_RETENTION_MS).toBeGreaterThanOrEqual(
      ORCHESTRATOR_REQUEST_REPLAY_MS,
    );
  });
});

describe('rethrowOrchestratorConflict', () => {
  it('turns the unique index violation into a 409', () => {
    const violation = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: ORCHESTRATOR_SESSION_INDEX,
    });
    expect(() => rethrowOrchestratorConflict(violation)).toThrow(OrchestratorSessionExistsError);
    expect(new OrchestratorSessionExistsError()).toBeInstanceOf(ConflictException);
    expect(new OrchestratorSessionExistsError().getStatus()).toBe(409);
  });

  it('rethrows anything else unchanged', () => {
    const branch = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'sessions_project_branch_idx',
    });
    expect(() => rethrowOrchestratorConflict(branch)).toThrow(branch);
    const plain = new Error('connection lost');
    expect(() => rethrowOrchestratorConflict(plain)).toThrow(plain);
    expect(() => rethrowOrchestratorConflict(null)).toThrow();
    expect(() => rethrowOrchestratorConflict('text')).toThrow('text');
  });
});

describe('NoWorkerWaitNotifications', () => {
  it('names no notification', async () => {
    expect(await new NoWorkerWaitNotifications().needsInputNotificationId()).toBeNull();
  });
});
