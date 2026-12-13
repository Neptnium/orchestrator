import { HostedToolSchema, type HostedTool, type HostedToolAnswer } from '@app/protocol';
import { MCP_PROTOCOL_VERSION, type McpRequestHandler } from '@agentclientprotocol/sdk/unstable';
import { z } from 'zod';

const workspace = {
  list: 'List a directory in the sandbox workspace.',
  read: 'Read text from a workspace-relative file in the sandbox.',
  write: 'Write text to a workspace-relative file in the sandbox.',
  edit: 'Replace exactly one occurrence of oldText in a sandbox workspace file.',
  search: 'Find a fixed string in files in the sandbox workspace.',
  shell: 'Run a shell command at the root of the sandbox workspace.',
};
const call = z.object({
  name: z.enum(['list', 'read', 'write', 'edit', 'search', 'shell']),
  arguments: z.record(z.string(), z.unknown()).optional(),
});
const tools = HostedToolSchema.options.flatMap((option) => {
  const { kind, ...shape } = option.shape;
  const name = kind.value;
  return name === 'exec'
    ? []
    : [
        {
          name,
          description: workspace[name],
          inputSchema: z.toJSONSchema(z.object(shape as z.ZodRawShape)),
        },
      ];
});

/**
 * Serves the hosted Claude process an MCP workspace with only the sandbox tools.
 *
 * @param forward - The current turn's authenticated sandbox tool implementation.
 * @returns The MCP-over-ACP request handler.
 */
export function hostedWorkspaceMcp(
  forward: (tool: HostedTool, signal: AbortSignal) => Promise<HostedToolAnswer>,
): McpRequestHandler {
  return async ({ method, params, signal }) => {
    switch (method) {
      case 'server/discover':
        return {
          result: {
            supportedVersions: [MCP_PROTOCOL_VERSION],
            capabilities: { tools: {} },
          },
        };
      case 'ping':
        return { result: {} };
      case 'tools/list':
        return { result: { tools } };
      case 'tools/call': {
        const requested = call.safeParse(params);
        if (!requested.success)
          return { error: { code: -32602, message: 'Unknown workspace tool or invalid input' } };
        const tool = HostedToolSchema.safeParse({
          ...requested.data.arguments,
          kind: requested.data.name,
        });
        if (!tool.success)
          return { error: { code: -32602, message: 'Invalid workspace tool input' } };
        const result = await forward(tool.data, signal);
        return {
          result: { content: [{ type: 'text', text: result.output }], isError: !result.ok },
        };
      }
      default:
        return { error: { code: -32601, message: 'Method not available on the workspace server' } };
    }
  };
}
