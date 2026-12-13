import { validateHeaderValue } from 'node:http';
import type { ProjectMcpServer } from '@app/protocol';

/** Project MCP declarations and the in-memory values they reference. */
export interface DriverMcpSettings {
  /** MCP definitions, as saved in project settings. */
  servers: readonly ProjectMcpServer[];
  /** Project values only. Agent credentials and the sandbox environment are separate. */
  variables: Readonly<Record<string, string>>;
  /** Destinations exempted from the restricted proxy for sandbox infrastructure. */
  directHosts: readonly string[];
  /** Report a server the driver cannot configure. The reason must contain no value. */
  unavailable: (name: string, reason: string) => void;
}

/** An MCP server ready to hand to an agent, with resolved values kept in memory. */
export type ResolvedMcpServer =
  | { name: string; type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { name: string; type: 'http' | 'sse'; url: string; headers: Record<string, string> };

/**
 * Resolves references against this project's environment and excludes servers
 * the driver cannot use. Never falls back to the process environment.
 *
 * @param settings - Project declarations and current variable values.
 * @param remote - Remote transports supported by the driver.
 * @returns Servers to pass to the driver, with no partially configured entry.
 */
export function resolveMcpServers(
  settings: DriverMcpSettings | undefined,
  remote: { http?: boolean; sse?: boolean },
): ResolvedMcpServer[] {
  if (settings === undefined) return [];
  const servers: ResolvedMcpServer[] = [];
  for (const server of settings.servers) {
    if (server.type !== 'stdio') {
      if (remote[server.type] !== true) {
        settings.unavailable(server.name, 'this agent does not support the transport');
        continue;
      }
      const host = new URL(server.url).hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
      if (settings.directHosts.includes(host)) {
        settings.unavailable(server.name, 'the destination bypasses the restricted egress proxy');
        continue;
      }
    }
    const refs = server.type === 'stdio' ? server.env : server.headers;
    const missing = refs.find(({ from }) => !Object.hasOwn(settings.variables, from));
    if (missing !== undefined) {
      settings.unavailable(server.name, `project environment variable ${missing.from} is unset`);
      continue;
    }
    const values = Object.fromEntries(
      refs.map(({ name, from }) => [name, settings.variables[from] ?? '']),
    );
    if (server.type === 'stdio') {
      servers.push({
        name: server.name,
        type: server.type,
        command: server.command,
        args: server.args,
        env: values,
      });
    } else {
      try {
        for (const [name, value] of Object.entries(values)) validateHeaderValue(name, value);
      } catch {
        settings.unavailable(
          server.name,
          'a project environment value is invalid as an HTTP header',
        );
        continue;
      }
      servers.push({ name: server.name, type: server.type, url: server.url, headers: values });
    }
  }
  return servers;
}
