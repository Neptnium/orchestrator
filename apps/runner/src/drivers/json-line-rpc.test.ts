import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonLineRpc } from './json-line-rpc.js';

function connection() {
  const input = new PassThrough();
  const output = new PassThrough();
  const onRequest = vi.fn(() => Promise.resolve({}));
  const onNotification = vi.fn();
  const rpc = new JsonLineRpc(input, output, { onRequest, onNotification });
  return { input, output, rpc, onRequest, onNotification };
}

afterEach(() => vi.useRealTimers());

describe('F20: Codex JSON-RPC transport', () => {
  it('ignores malformed JSON and envelopes without dispatching handlers', () => {
    const { input, rpc, onRequest, onNotification } = connection();
    try {
      input.write('!\n');
      input.write('null\n');
      input.write('{"id":{},"method":"request"}\n');
      input.write('{"method":"ambiguous","result":{}}\n');
      const valid = '{"method":"valid","params":{}}';
      input.write(`${valid}\n`);
      expect(onRequest).not.toHaveBeenCalled();
      expect(onNotification.mock.calls).toEqual([['valid', {}, Buffer.byteLength(valid)]]);
    } finally {
      rpc.close();
    }
  });

  it.each(['"error":{}', '"result":{},"error":{"code":1,"message":"bad"}'])(
    'rejects a matching response with invalid fields (%s)',
    async (fields) => {
      const { input, rpc } = connection();
      const rejected = vi.fn();
      void rpc.request('ping', {}).catch(rejected);
      try {
        input.write(`{"id":1,${fields}}\n`);
        await Promise.resolve();
        expect(rejected).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'RpcRequestError',
            error: { code: -32600, message: 'invalid response envelope' },
          }),
        );
      } finally {
        rpc.close();
      }
    },
  );

  it.each(['input', 'output', 'close'] as const)(
    'settles pending requests and ends immediately on %s',
    async (source) => {
      const peers = connection();
      const rejection = expect(peers.rpc.request('ping', {})).rejects.toMatchObject({
        name: 'RpcRequestError',
        method: 'ping',
      });
      const ended = vi.fn();
      void peers.rpc.ended.then(ended);
      try {
        if (source === 'close') peers.rpc.close();
        else peers[source].emit('error', new Error('test pipe error'));
        await rejection;
        expect(ended).toHaveBeenCalledOnce();
        expect(peers.input.listenerCount('data')).toBe(0);
        peers.input.write('{"method":"late"}\n');
        expect(peers.onNotification).not.toHaveBeenCalled();
      } finally {
        peers.input.end();
        await rejection;
      }
    },
  );

  it('rejects an oversized UTF-8 frame before its newline arrives', async () => {
    const { input, rpc } = connection();
    const pending = rpc.request('ping', {});
    const rejected = vi.fn<(error: unknown) => void>();
    void pending.catch(rejected);
    try {
      const piece = Buffer.from('é'.repeat(1024 * 1024));
      for (let i = 0; i < 5; i++) input.write(piece);
      await Promise.resolve();
      expect(rejected.mock.calls[0]?.[0]).toMatchObject({
        error: { message: 'incoming frame exceeds 8 MiB' },
      });
    } finally {
      rpc.close();
    }
  });

  it('expires an unanswered RPC and closes the connection', async () => {
    vi.useFakeTimers();
    const { rpc } = connection();
    const rejected = vi.fn<(error: unknown) => void>();
    const ended = vi.fn();
    void rpc.request('ping', {}).catch(rejected);
    void rpc.ended.then(ended);
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(rejected.mock.calls[0]?.[0]).toMatchObject({
        error: { message: 'request timed out' },
      });
      expect(ended).toHaveBeenCalledOnce();
    } finally {
      rpc.close();
    }
  });

  it('lets an optional read expire without ending the connection', async () => {
    vi.useFakeTimers();
    const { input, rpc } = connection();
    try {
      const reading = expect(rpc.request('read', {}, undefined, 5000)).rejects.toMatchObject({
        method: 'read',
        error: { message: 'request timed out' },
      });
      const required = rpc.request('turn/start', {});
      await vi.advanceTimersByTimeAsync(5000);
      await reading;
      input.write('{"id":1,"result":{}}\n');
      input.write('{"id":2,"result":{"turnId":"t-1"}}\n');
      await expect(required).resolves.toEqual({ turnId: 't-1' });
    } finally {
      rpc.close();
    }
  });
});
