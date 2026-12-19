import { createInterface } from 'node:readline';

const openCode = process.argv[2] === 'opencode';
const sessionId = 'fake-conversation';
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
const update = (body) => send({ method: 'session/update', params: { sessionId, update: body } });
const text = (value) => ({ type: 'text', text: value });
const models = openCode
  ? ['openai/gpt-5.2', 'openai/next', 'anthropic/claude-sonnet-4-6']
  : ['gemini-2.5-flash', 'gemini-2.5-pro'];
let model = models[0];
let pending;
let resumed = false;
const session = () =>
  openCode
    ? {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            name: 'Model',
            currentValue: model,
            options: models.map((value) => ({ value, name: value })),
          },
        ],
      }
    : {
        models: {
          currentModelId: model,
          availableModels: models.map((modelId) => ({ modelId, name: modelId })),
        },
        modes: { currentModeId: 'autoEdit', availableModes: [{ id: 'default', name: 'Manual' }] },
      };

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      reply({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true },
        },
      });
      break;
    case 'session/new':
      reply({ sessionId, ...session() });
      break;
    case 'session/load':
      resumed = true;
      if (params.sessionId !== sessionId) process.exit(1);
      update({ sessionUpdate: 'agent_message_chunk', content: text('historical replay') });
      reply(session());
      break;
    case 'authenticate':
    case 'session/set_mode':
      if (
        (params.methodId ?? params.modeId) !==
        (method === 'authenticate' ? 'gemini-api-key' : 'default')
      )
        process.exit(2);
      reply({});
      break;
    case 'session/set_model':
    case 'session/set_config_option':
      model = params.modelId ?? params.value;
      reply(openCode ? session() : {});
      break;
    case 'session/prompt': {
      const prompt = params.prompt[0].text;
      if (prompt === 'auth') {
        send({ id, error: { code: -32000, message: 'Authentication required' } });
        break;
      }
      if (prompt === 'die') process.exit(7);
      if (prompt === 'malformed') {
        reply({ stopReason: 'bad' });
        break;
      }
      const resource = params.prompt.find((block) => block.type === 'resource');
      update({
        sessionUpdate: 'agent_message_chunk',
        content: text(resource?.resource.text ?? prompt),
      });
      pending = id;
      if (prompt === 'cancel') {
        if (!resumed) process.exit(3);
        break;
      }
      update({ sessionUpdate: 'agent_thought_chunk', content: text('checking') });
      const toolCall = {
        toolCallId: 'task',
        kind: 'execute',
        title: 'Run checks',
        rawInput: { command: 'test' },
      };
      update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
      send({
        id: 'permission',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall,
          options: [
            { kind: 'allow_once', name: 'Allow', optionId: 'yes' },
            { kind: 'reject_once', name: 'Deny', optionId: 'no' },
          ],
        },
      });
      break;
    }
    case 'session/cancel':
      send({ id: pending, result: { stopReason: 'cancelled' } });
      break;
    default:
      if (id === 'permission') {
        const todos = [{ content: 'check', priority: 'medium', status: 'completed' }];
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'task',
          status: 'completed',
          rawOutput: { output: result.outcome.optionId, ...(openCode && { metadata: { todos } }) },
        });
        if (!openCode) update({ sessionUpdate: 'plan', entries: todos });
        send({
          id: pending,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
          },
        });
      }
  }
}
