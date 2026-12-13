import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EgressDecision, EgressDecisionRequest } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { DecisionCache, serverDecide } from './decisions.js';

const QUESTION: EgressDecisionRequest = { address: '10.89.0.2', host: 'pypi.org', port: 443 };
const ALLOWED: EgressDecision = {
  allow: true,
  reason: 'allowed',
  ttlSeconds: 10,
  sandbox: 'sbx-1:1',
};

describe('DecisionCache', () => {
  it('reuses an answer for its time to live, per client, host and port', async () => {
    let now = 0;
    let questions = 0;
    const cache = new DecisionCache(
      () => {
        questions++;
        return Promise.resolve(ALLOWED);
      },
      () => now,
    );
    await cache.decide(QUESTION);
    now = 9_999;
    await cache.decide(QUESTION);
    expect(questions).toBe(1);
    await cache.decide({ ...QUESTION, port: 80 });
    await cache.decide({ ...QUESTION, address: '10.89.0.3' });
    expect(questions).toBe(3);
    now = 10_000;
    await cache.decide(QUESTION);
    expect(questions).toBe(4);
  });

  it('asks once for concurrent callers, and caches neither failures nor a zero time to live', async () => {
    let questions = 0;
    let answer: Promise<EgressDecision> = Promise.reject(new Error('down'));
    const cache = new DecisionCache(() => {
      questions++;
      return answer;
    });
    await expect(cache.decide(QUESTION)).rejects.toThrow('down');
    let release: (decision: EgressDecision) => void = () => undefined;
    answer = new Promise((resolve) => {
      release = resolve;
    });
    const both = Promise.all([cache.decide(QUESTION), cache.decide(QUESTION)]);
    release({ ...ALLOWED, ttlSeconds: 0 });
    expect(await both).toEqual([
      { ...ALLOWED, ttlSeconds: 0 },
      { ...ALLOWED, ttlSeconds: 0 },
    ]);
    expect(questions).toBe(2);
    answer = Promise.resolve(ALLOWED);
    await cache.decide(QUESTION);
    expect(questions).toBe(3);
  });
});

describe('serverDecide', () => {
  it('posts the question with the credential of the file, and checks the answer', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'orch-egress-proxy-'));
    const tokenFile = join(directory, 'proxy-token');
    writeFileSync(tokenFile, 'egress_first\n');
    const authorizations: (string | undefined)[] = [];
    const bodies: unknown[] = [];
    let reply: { status: number; body: unknown } = { status: 200, body: ALLOWED };
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        authorizations.push(req.headers.authorization);
        bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/egress/decisions`;
    try {
      const decide = serverDecide(url, tokenFile, 2_000);
      await expect(decide(QUESTION)).resolves.toEqual(ALLOWED);
      expect(bodies).toEqual([QUESTION]);
      // A restarted server wrote a new credential: the next question carries it.
      writeFileSync(tokenFile, 'egress_second\n');
      await decide(QUESTION);
      expect(authorizations).toEqual(['Bearer egress_first', 'Bearer egress_second']);
      reply = { status: 403, body: { message: 'caller is not the egress proxy' } };
      await expect(decide(QUESTION)).rejects.toThrow('403');
      reply = { status: 200, body: { allow: 'yes' } };
      await expect(decide(QUESTION)).rejects.toThrow();
      // No credential yet (the server has not started): no question is sent.
      rmSync(tokenFile);
      await expect(decide(QUESTION)).rejects.toThrow(/ENOENT/);
      expect(bodies).toHaveLength(4);
    } finally {
      rmSync(directory, { recursive: true, force: true });
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
