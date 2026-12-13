import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { FORWARDED_BY_HEADER, forwardRequest, proxyUpgrade, wasForwarded } from './forwarding.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(resolve);
        }),
    ),
  );
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

describe('forwarding', () => {
  it('sends the request as received, but its hop-by-hop headers and X-Real-IP', async () => {
    let seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string } = {
      headers: {},
      body: '',
    };
    const target = await listen(
      createServer((request, response) => {
        let body = '';
        request.on('data', (chunk: Buffer) => (body += chunk.toString()));
        request.on('end', () => {
          seen = { method: request.method, url: request.url, headers: request.headers, body };
          response.writeHead(409, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ code: 'busy' }));
        });
      }),
    );
    const answer = await forwardRequest(
      target,
      {
        method: 'POST',
        headers: {
          host: 'app.example',
          origin: 'https://app.example',
          cookie: 'session=abc',
          'sec-fetch-site': 'same-origin',
          'x-real-ip': '203.0.113.9',
          connection: 'keep-alive',
          'content-length': '999',
        },
      },
      '/api/sessions/s/browser/commands?x=1',
      { op: 'reload' },
      'server-1',
    );
    expect(answer).toEqual({ status: 409, body: { code: 'busy' } });
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/api/sessions/s/browser/commands?x=1');
    expect(seen.body).toBe('{"op":"reload"}');
    expect(seen.headers).toMatchObject({
      host: 'app.example',
      origin: 'https://app.example',
      cookie: 'session=abc',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'content-length': '15',
      [FORWARDED_BY_HEADER]: 'server-1',
    });
    expect(seen.headers['x-real-ip']).toBeUndefined();
    expect(wasForwarded(seen.headers)).toBe(true);
    expect(wasForwarded({})).toBe(false);
  });

  it('fails on an answer that is not JSON and on a server that cannot be reached', async () => {
    const target = await listen(
      createServer((_request, response) => {
        response.end('<html>');
      }),
    );
    await expect(
      forwardRequest(target, { method: 'GET', headers: {} }, '/', undefined, 's'),
    ).rejects.toThrow(/not JSON/);
    await expect(
      forwardRequest('http://127.0.0.1:1', { method: 'GET', headers: {} }, '/', undefined, 's'),
    ).rejects.toThrow();
  });

  it('joins a WebSocket to the other server, and passes a refusal on', async () => {
    const sockets = new WebSocketServer({ noServer: true });
    const upstreamHeaders: IncomingHttpHeaders[] = [];
    const target = createServer();
    target.on('upgrade', (request, socket: Duplex, head) => {
      upstreamHeaders.push(request.headers);
      if (request.url === '/refused') {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      sockets.handleUpgrade(request, socket, head, (ws) => {
        ws.on('message', (data: Buffer) => {
          ws.send(`echo ${data.toString('utf8')}`);
        });
      });
    });
    const targetUrl = await listen(target);
    const front = createServer();
    front.on('upgrade', (request, socket: Duplex, head) => {
      proxyUpgrade(targetUrl, request, socket, head, 'front', () => {
        socket.destroy();
      });
    });
    const frontUrl = (await listen(front)).replace('http', 'ws');

    const client = new WebSocket(`${frontUrl}/stream`, { headers: { cookie: 'session=abc' } });
    const echoed = await new Promise<string>((resolve, reject) => {
      client.once('open', () => {
        client.send('ping');
      });
      client.once('message', (data) => {
        resolve((data as Buffer).toString());
      });
      client.once('error', reject);
    });
    expect(echoed).toBe('echo ping');
    expect(upstreamHeaders[0]).toMatchObject({
      cookie: 'session=abc',
      [FORWARDED_BY_HEADER]: 'front',
    });
    client.terminate();

    const refused = new WebSocket(`${frontUrl}/refused`);
    const status = await new Promise<number>((resolve) => {
      refused.once('unexpected-response', (_request, response) => {
        resolve(response.statusCode ?? 0);
      });
      refused.once('error', () => {
        resolve(-1);
      });
    });
    expect(status).toBe(401);
    sockets.close();
  });

  it('lets the caller answer when the other server cannot be reached', async () => {
    let answeredHere = false;
    const front = createServer();
    front.on('upgrade', (request, socket: Duplex, head) => {
      proxyUpgrade('http://127.0.0.1:1', request, socket, head, 'front', () => {
        answeredHere = true;
        socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n');
      });
    });
    const frontUrl = (await listen(front)).replace('http', 'ws');
    const client = new WebSocket(`${frontUrl}/stream`);
    const status = await new Promise<number>((resolve) => {
      client.once('unexpected-response', (_request, response) => {
        resolve(response.statusCode ?? 0);
      });
      client.once('error', () => {
        resolve(-1);
      });
    });
    expect(answeredHere).toBe(true);
    expect(status).toBe(503);
  });

  it('sends a forwarded request to the registered server only, whatever its target says', async () => {
    const hits: { server: string; url?: string; cookie?: string }[] = [];
    const record = (name: string): Server =>
      createServer((request, response) => {
        hits.push({ server: name, url: request.url, cookie: request.headers.cookie });
        response.setHeader('content-type', 'application/json');
        response.end('{}');
      });
    const registered = await listen(record('registered'));
    const elsewhere = await listen(record('elsewhere'));
    const authority = new URL(elsewhere).host;
    for (const target of [
      `http://${authority}/api/sessions/s/workspace/tree?path=a`,
      `//${authority}/api/sessions/s/workspace/tree?path=a`,
    ]) {
      await forwardRequest(
        registered,
        { method: 'GET', headers: { cookie: 'session=abc' } },
        target,
        undefined,
        'front',
      );
    }
    expect(hits).toEqual([
      { server: 'registered', url: '/api/sessions/s/workspace/tree?path=a', cookie: 'session=abc' },
      {
        server: 'registered',
        url: '/api/sessions/s/workspace/tree?path=a',
        cookie: 'session=abc',
      },
    ]);
  });

  it('hands an upgrade over to the registered server only, whatever its target says', async () => {
    const upgrades: { server: string; url?: string; cookie?: string }[] = [];
    const record = async (name: string): Promise<string> => {
      const server = createServer();
      server.on('upgrade', (request, socket: Duplex) => {
        upgrades.push({ server: name, url: request.url, cookie: request.headers.cookie });
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      });
      return listen(server);
    };
    const registered = await record('registered');
    const authority = new URL(await record('elsewhere')).host;
    const front = createServer();
    front.on('upgrade', (request, socket: Duplex, head) => {
      proxyUpgrade(registered, request, socket, head, 'front', () => {
        socket.destroy();
      });
    });
    const frontPort = Number(new URL(await listen(front)).port);
    for (const target of [`http://${authority}/stream?x=1`, `//${authority}/stream?x=1`]) {
      // An absolute-form (or protocol-relative) request target, as a raw client may send.
      await new Promise<void>((resolve, reject) => {
        const client = connect(frontPort, '127.0.0.1', () => {
          client.write(
            `GET ${target} HTTP/1.1\r\nHost: app.example\r\nCookie: session=abc\r\n` +
              'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
          );
        });
        client.on('data', () => undefined);
        client.on('error', reject);
        client.on('close', () => {
          resolve();
        });
      });
    }
    expect(upgrades).toEqual([
      { server: 'registered', url: '/stream?x=1', cookie: 'session=abc' },
      { server: 'registered', url: '/stream?x=1', cookie: 'session=abc' },
    ]);
  });

  it('drops the content encoding of a body it serializes again', async () => {
    let seen: IncomingHttpHeaders = {};
    let body = '';
    const target = await listen(
      createServer((request, response) => {
        seen = request.headers;
        request.on('data', (chunk: Buffer) => (body += chunk.toString()));
        request.on('end', () => {
          response.setHeader('content-type', 'application/json');
          response.end('{}');
        });
      }),
    );
    // Express inflated the gzip body before the controller read it.
    await forwardRequest(
      target,
      {
        method: 'POST',
        headers: { 'content-encoding': 'gzip', 'content-type': 'application/json' },
      },
      '/api/sessions/s/browser/commands',
      { op: 'reload' },
      'front',
    );
    expect(seen['content-encoding']).toBeUndefined();
    expect(body).toBe('{"op":"reload"}');
  });
});
