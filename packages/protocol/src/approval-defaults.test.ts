import { describe, expect, it } from 'vitest';
import { clampApprovalMode, LEGACY_APPROVAL_MODE, NEW_SESSION_APPROVAL_MODE } from './agent.js';
import {
  DEFAULT_PROJECT_SETTINGS,
  FALLBACK_ROLE_AGENT,
  isUnsetRoleAgent,
  newSessionApprovalMode,
  offeredRoleAgent,
  ProjectSettingsSchema,
  resolveSessionAgent,
} from './project-settings.js';

const claude = { driver: 'claude-code' as const, model: null, effort: null };

describe('the two approval mode defaults', () => {
  it('keep sessions that recorded no mode cautious, and start new ones in Auto', () => {
    expect(LEGACY_APPROVAL_MODE).toBe('approve_for_me');
    expect(NEW_SESSION_APPROVAL_MODE).toBe('auto');
    // A stored project whose role was never set still reads the legacy mode.
    expect(ProjectSettingsSchema.parse({}).agents.worker.approvalMode).toBe('approve_for_me');
    expect(FALLBACK_ROLE_AGENT.approvalMode).toBe('approve_for_me');
  });
});

describe('clampApprovalMode', () => {
  it('lowers a mode to the maximum, and leaves it without one', () => {
    expect(clampApprovalMode('auto', 'approve_for_me')).toBe('approve_for_me');
    expect(clampApprovalMode('auto_approve', 'auto')).toBe('auto');
    expect(clampApprovalMode('auto', 'auto_approve')).toBe('auto');
    expect(clampApprovalMode('auto', undefined)).toBe('auto');
  });
});

describe('offeredRoleAgent', () => {
  it('offers Auto for a role the project never set, and a set role as stored', () => {
    expect(isUnsetRoleAgent(FALLBACK_ROLE_AGENT)).toBe(true);
    expect(offeredRoleAgent(null, 'worker').approvalMode).toBe('auto');
    expect(offeredRoleAgent(DEFAULT_PROJECT_SETTINGS, 'orchestrator').approvalMode).toBe('auto');
    const set = ProjectSettingsSchema.parse({
      agents: { worker: { ...claude, approvalMode: 'approve_for_me' } },
    });
    expect(offeredRoleAgent(set, 'worker')).toEqual({ ...claude, approvalMode: 'approve_for_me' });
  });
});

describe('newSessionApprovalMode', () => {
  const unset = FALLBACK_ROLE_AGENT;

  it('gives a new session that chose nothing Auto, clamped by the workspace maximum', () => {
    expect(newSessionApprovalMode({}, unset, {})).toBe('auto');
    expect(newSessionApprovalMode({ driver: 'claude-code' }, unset, {})).toBe('auto');
    expect(newSessionApprovalMode({}, unset, { policyMax: 'approve_for_me' })).toBe(
      'approve_for_me',
    );
    expect(newSessionApprovalMode({}, unset, { policyMax: 'auto_approve' })).toBe('auto');
  });

  it('keeps a chosen mode, Aider, and a role the project set', () => {
    expect(newSessionApprovalMode({ approvalMode: 'auto_approve' }, unset, {})).toBeUndefined();
    expect(newSessionApprovalMode({ driver: 'aider' }, unset, {})).toBeUndefined();
    const role = { ...claude, approvalMode: 'approve_for_me' as const };
    expect(newSessionApprovalMode({}, role, {})).toBe('approve_for_me');
    const permissive = { ...claude, approvalMode: 'auto_approve' as const };
    // A stored role above the maximum is refused at start, as before: not clamped here.
    expect(newSessionApprovalMode({}, permissive, { policyMax: 'auto' })).toBe('auto_approve');
  });

  it("never hands Aider's Never ask down from a session in a lower mode", () => {
    // Aider runs only in Never ask: under an Auto parent it gets Auto, and
    // the server then refuses to start it.
    expect(newSessionApprovalMode({ driver: 'aider' }, unset, { sourceMode: 'auto' })).toBe('auto');
    expect(
      newSessionApprovalMode({ driver: 'aider' }, unset, { sourceMode: 'approve_for_me' }),
    ).toBe('approve_for_me');
    expect(
      newSessionApprovalMode({ driver: 'aider' }, unset, { sourceMode: 'auto_approve' }),
    ).toBeUndefined();
    expect(resolveSessionAgent({ driver: 'aider', approvalMode: 'auto' }, unset).approvalMode).toBe(
      'auto',
    );
  });

  it('never gives a continuation more than the session it comes from', () => {
    expect(newSessionApprovalMode({}, unset, { sourceMode: 'approve_for_me' })).toBe(
      'approve_for_me',
    );
    const role = { ...claude, approvalMode: 'auto_approve' as const };
    expect(newSessionApprovalMode({}, role, { sourceMode: 'auto' })).toBe('auto');
  });

  it('agrees with resolveSessionAgent once written as the choice', () => {
    const mode = newSessionApprovalMode({ driver: 'codex' }, unset, {});
    expect(resolveSessionAgent({ driver: 'codex', approvalMode: mode }, unset).approvalMode).toBe(
      'auto',
    );
  });
});
