import { createInterface } from 'node:readline';

const tools = [
  { name: 'ping', description: 'Report the fixture mode', inputSchema: { type: 'object' } },
];

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result;
  switch (request.method) {
    case 'initialize':
      result = {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'local-fixture', version: '1.0.0' },
      };
      break;
    case 'tools/list':
      result = { tools };
      break;
    case 'tools/call':
      if (request.params.name === 'ping') {
        result = {
          content: [
            { type: 'text', text: process.env.FIXTURE_MODE === 'ready' ? 'pong' : 'mode missing' },
          ],
        };
      }
      break;
  }
  process.stdout.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: request.id,
      ...(result === undefined
        ? { error: { code: -32601, message: 'Unknown method' } }
        : { result }),
    }) + '\n',
  );
}
