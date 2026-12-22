import { describe, expect, it } from 'vitest';
import {
  AGENT_ACCOUNT_HOLDER_KINDS,
  type AgentAccountHolder,
  AgentAccountHolderSchema,
  agentAccountHolderSentence,
  AgentCatalogBusyErrorSchema,
} from './agent-accounts.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const holder = (kind: AgentAccountHolder['kind'], name: string | null = null): AgentAccountHolder =>
  AgentAccountHolderSchema.parse({ kind, sessionId: name === null ? null : SESSION, name });

describe('agentAccountHolderSentence', () => {
  it('speaks of a running session only when one is at work', () => {
    for (const kind of AGENT_ACCOUNT_HOLDER_KINDS) {
      const sentence = agentAccountHolderSentence(holder(kind));
      expect(sentence.includes('running session')).toBe(kind === 'running_session');
      expect(sentence.length).toBeGreaterThan(20);
    }
  });

  it('names the session when the caller may read it, and not otherwise', () => {
    expect(agentAccountHolderSentence(holder('running_session', 'Fix the build'))).toBe(
      "This account has a running session (“Fix the build”). Try again when it's idle.",
    );
    expect(agentAccountHolderSentence(holder('running_session'))).toBe(
      "This account has a running session. Try again when it's idle.",
    );
    expect(agentAccountHolderSentence(holder('open_session', 'Fix the build'))).toContain(
      'idle session “Fix the build”',
    );
    expect(agentAccountHolderSentence(holder('open_session'))).toContain('an idle session');
  });

  it('says a sign-in is in progress, without a session', () => {
    expect(agentAccountHolderSentence(holder('sign_in'))).toContain('sign-in');
  });
});

describe('AgentCatalogBusyErrorSchema', () => {
  it('reads the refusal of the server, whatever else its error body carries', () => {
    const body = {
      statusCode: 409,
      error: 'Conflict',
      code: 'account_busy',
      message: agentAccountHolderSentence(holder('sign_in')),
      holder: holder('sign_in'),
    };
    expect(AgentCatalogBusyErrorSchema.parse(body).holder.kind).toBe('sign_in');
    expect(AgentCatalogBusyErrorSchema.safeParse({ ...body, code: 'other' }).success).toBe(false);
    expect(
      AgentCatalogBusyErrorSchema.safeParse({ ...body, holder: { kind: 'sign_in' } }).success,
    ).toBe(false);
  });
});
