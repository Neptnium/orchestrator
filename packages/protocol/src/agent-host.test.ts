import { describe, expect, it } from 'vitest';
import {
  applyProjectSettingsPatch,
  OrganizationPolicySchema,
  StoredOrganizationPolicySchema,
  parseRunnerMessage,
  parseServerMessage,
  ProjectSettingsPatchSchema,
  ProjectSettingsSchema,
  RUNNER_CAPABILITIES,
  RunnerTokenScopeSchema,
} from './index.js';

const SESSION = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const COMMAND = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e60';

// The agent host execution mode was removed: what an older peer, a stored
// command or stored settings still say about it must parse, read as the
// only mode left (the agent runs in the sandbox). Stored organization
// policies lose the field in the migration that removed the mode.
describe('the removed agent host mode', () => {
  it('drops the mode from a stored or resent session.attach command', () => {
    const message = parseServerMessage(
      JSON.stringify({
        type: 'command',
        command: {
          kind: 'session.attach',
          commandId: COMMAND,
          sessionId: SESSION,
          name: 'Formerly hosted',
          driver: 'fake',
          agentExecutionMode: 'agent_host',
          repoUrl: null,
          nextSeq: 2,
        },
      }),
    );
    expect(message.type).toBe('command');
    expect(message).toMatchObject({ command: { kind: 'session.attach', driver: 'fake' } });
    expect(JSON.stringify(message)).not.toContain('agentExecutionMode');
  });

  it('accepts a hello from an older runner that still announces the capability', () => {
    expect(RUNNER_CAPABILITIES).not.toContain('agent_host');
    const hello = {
      type: 'hello',
      protocolVersion: 1,
      sandboxId: SESSION,
      runnerVersion: '0.0.0',
      sessions: [],
      capabilities: ['command.receipts', 'agent_host'],
    };
    expect(parseRunnerMessage(JSON.stringify(hello))).toEqual(hello);
  });

  it('refuses the hosted frames an older runner could still send', () => {
    expect(() =>
      parseRunnerMessage(
        JSON.stringify({
          type: 'agent_host.sandbox',
          request: { action: 'poll', sessionId: SESSION, turnId: COMMAND },
        }),
      ),
    ).toThrow();
  });

  it('no longer grants the agent_host runner token scope', () => {
    expect(RunnerTokenScopeSchema.safeParse('agent_host').success).toBe(false);
  });

  it('ignores the mode in a settings patch and drops it from the patched settings', () => {
    const patch = ProjectSettingsPatchSchema.parse({
      shareOrchestratorSandbox: true,
      agentExecutionMode: 'agent_host',
    });
    expect(patch).toEqual({ shareOrchestratorSandbox: true });
    expect(ProjectSettingsPatchSchema.safeParse({ agentExecutionMode: 'agent_host' }).success).toBe(
      false,
    );
    const stored = ProjectSettingsSchema.parse({ agentExecutionMode: 'agent_host' });
    expect(stored).not.toHaveProperty('agentExecutionMode');
    expect(applyProjectSettingsPatch(stored, patch)).not.toHaveProperty('agentExecutionMode');
  });

  it('no longer has the organization policy field that limited the modes', () => {
    expect(OrganizationPolicySchema.safeParse({ allowedAgents: ['fake'] }).success).toBe(true);
    expect(
      OrganizationPolicySchema.safeParse({ allowedAgentExecutionModes: ['in_sandbox'] }).success,
    ).toBe(false);
    // A server of the previous version can still store it during a rolling upgrade.
    expect(
      StoredOrganizationPolicySchema.parse({
        allowedAgentExecutionModes: ['agent_host'],
        allowedAgents: ['fake'],
      }),
    ).toEqual({ allowedAgents: ['fake'] });
    expect(StoredOrganizationPolicySchema.safeParse({ unknownField: true }).success).toBe(false);
  });
});
