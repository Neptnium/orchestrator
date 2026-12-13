import {
  MAX_PROJECT_MCP_SERVERS,
  ProjectMcpServersSchema,
  type Project,
  type ProjectMcpServer,
} from '@app/protocol';
import { useId, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { Textarea } from '../../../ui/Textarea';
import { TextField } from '../../../ui/TextField';
import { PencilButton, SettingRow } from '../controls';
import { FieldMessage, TabScroll } from '../layout';
import { sameValue, useProjectPatch } from '../project-patch';
import { useUnsavedChanges } from '../unsaved-changes';

const TRANSPORTS = { stdio: 'Stdio', http: 'Streamable HTTP', sse: 'HTTP with SSE' } as const;

interface Draft {
  name: string;
  type: ProjectMcpServer['type'];
  command: string;
  args: string;
  url: string;
  env: string;
  headers: string;
}

function bindingsText(bindings: { name: string; from: string }[]): string {
  return bindings.map(({ name, from }) => `${name}=${from}`).join('\n');
}

function draftOf(server?: ProjectMcpServer): Draft {
  return {
    name: server?.name ?? '',
    type: server?.type ?? 'stdio',
    command: server?.type === 'stdio' ? server.command : '',
    args: server?.type === 'stdio' ? JSON.stringify(server.args) : '[]',
    url: server === undefined || server.type === 'stdio' ? '' : server.url,
    env: server?.type === 'stdio' ? bindingsText(server.env) : '',
    headers: server === undefined || server.type === 'stdio' ? '' : bindingsText(server.headers),
  };
}

function bindingsOf(text: string): { name: string; from: string }[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const match = /^([^=]+)=([^=]+)$/.exec(line);
      if (match?.[1] === undefined || match[2] === undefined) {
        throw new Error('Enter each reference as NAME=PROJECT_VARIABLE.');
      }
      return { name: match[1].trim(), from: match[2].trim() };
    });
}

function serverOf(draft: Draft): unknown {
  const { name, type } = draft;
  if (type !== 'stdio')
    return { name, type, url: draft.url.trim(), headers: bindingsOf(draft.headers) };
  let args: unknown;
  try {
    args = JSON.parse(draft.args.trim() || '[]') as unknown;
  } catch {
    throw new Error('Enter arguments as a JSON list of strings.');
  }
  return { name, type, command: draft.command.trim(), args, env: bindingsOf(draft.env) };
}

/**
 * Edits the project's MCP server list and saves it through the project settings patch.
 *
 * @param props - Project whose MCP servers are managed.
 * @returns The MCP servers tab.
 */
export function McpTab({ project }: { project: Project }) {
  const servers = project.settings.mcpServers;
  const save = useProjectPatch(project.id);
  const transportId = useId();
  const helpId = useId();
  const [editing, setEditing] = useState<{
    original: ProjectMcpServer | undefined;
    draft: Draft;
  }>();
  const [error, setError] = useState<string | null>(null);
  const draft = editing?.draft;
  useUnsavedChanges(
    'mcp-servers',
    'MCP servers',
    editing !== undefined && !sameValue(editing.draft, draftOf(editing.original)),
  );

  function edit(original?: ProjectMcpServer): void {
    setEditing({ original, draft: draftOf(original) });
    setError(null);
  }

  function change(update: Partial<Draft>): void {
    if (editing === undefined) return;
    setEditing({ ...editing, draft: { ...editing.draft, ...update } });
    setError(null);
  }

  async function submit(next: unknown[]): Promise<void> {
    const checked = ProjectMcpServersSchema.safeParse(next);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      const field = issue?.path[1];
      setError(
        issue === undefined
          ? 'Invalid MCP configuration.'
          : typeof field === 'string'
            ? `${field.toUpperCase()} · ${issue.message}`
            : issue.message,
      );
      return;
    }
    setError(null);
    try {
      await save.mutateAsync({ settings: { mcpServers: checked.data } });
      setEditing(undefined);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  return (
    <TabScroll className="flex flex-col gap-3">
      <FieldMessage id={helpId} tone="note">
        Changes apply when an agent starts. Store credentials in Environment and refer to them by
        variable name. Restricted sandboxes require the server's host and port to be on the egress
        allowlist.
      </FieldMessage>

      {servers.length === 0 && draft === undefined && (
        <FieldMessage tone="note">No MCP servers configured.</FieldMessage>
      )}
      <div>
        {servers.map((server) => (
          <SettingRow key={server.name} label={server.name} description={TRANSPORTS[server.type]}>
            <PencilButton
              label={`Edit ${server.name}`}
              disabled={draft !== undefined || save.isPending}
              onClick={() => {
                edit(server);
              }}
            />
            <Button
              disabled={draft !== undefined || save.isPending}
              aria-label={`Remove ${server.name}`}
              onClick={() => void submit(servers.filter(({ name }) => name !== server.name))}
            >
              Remove
            </Button>
          </SettingRow>
        ))}
      </div>
      {draft === undefined && (
        <div>
          <Button
            disabled={save.isPending || servers.length >= MAX_PROJECT_MCP_SERVERS}
            onClick={() => {
              edit();
            }}
          >
            Add MCP server
          </Button>
        </div>
      )}
      {draft !== undefined && (
        <form
          aria-describedby={helpId}
          onSubmit={(event) => {
            event.preventDefault();
            try {
              const server = serverOf(draft);
              const original = editing?.original;
              // Resolve the original by name against the current query, including any refetch.
              const index =
                original === undefined
                  ? -1
                  : servers.findIndex(({ name }) => name === original.name);
              if (index < 0 && original !== undefined) {
                setError('This MCP server was removed. Cancel the edit to refresh the list.');
                return;
              }
              const next: unknown[] = [...servers];
              next[index < 0 ? next.length : index] = server;
              void submit(next);
            } catch (failure) {
              setError(errorMessage(failure));
            }
          }}
        >
          <fieldset
            disabled={save.isPending}
            className="m-0 flex min-w-0 flex-col gap-3 rounded-card border border-line p-3"
          >
            <legend className="px-1 text-ui">
              {editing?.original === undefined ? 'New MCP server' : 'Edit MCP server'}
            </legend>
            <TextField
              label="Name"
              value={draft.name}
              autoFocus
              autoComplete="off"
              onChange={(event) => {
                change({ name: event.target.value });
              }}
            />
            <label
              htmlFor={transportId}
              className="flex flex-col gap-1.5 text-secondary font-medium text-ink-2"
            >
              Transport
              <select
                id={transportId}
                className="h-[34px] rounded-control border border-input-stroke bg-surface px-2.5 text-ui text-ink mobile:h-10"
                value={draft.type}
                onChange={(event) => {
                  change({ type: event.target.value as Draft['type'] });
                }}
              >
                <option value="stdio">Stdio</option>
                <option value="http">Streamable HTTP</option>
                <option value="sse">HTTP with SSE (Claude Code)</option>
              </select>
            </label>
            {draft.type === 'stdio' ? (
              <>
                <TextField
                  label="Executable"
                  value={draft.command}
                  placeholder="node"
                  autoComplete="off"
                  onChange={(event) => {
                    change({ command: event.target.value });
                  }}
                />
                <Textarea
                  label="Arguments (JSON list)"
                  spellCheck={false}
                  value={draft.args}
                  onChange={(event) => {
                    change({ args: event.target.value });
                  }}
                />
                <Textarea
                  label="Environment references (one NAME=PROJECT_VARIABLE per line)"
                  placeholder="API_KEY=MY_PROJECT_KEY"
                  spellCheck={false}
                  value={draft.env}
                  onChange={(event) => {
                    change({ env: event.target.value });
                  }}
                />
              </>
            ) : (
              <>
                <TextField
                  label="URL"
                  value={draft.url}
                  placeholder="https://tools.example.com/mcp"
                  autoComplete="off"
                  onChange={(event) => {
                    change({ url: event.target.value });
                  }}
                />
                <Textarea
                  label="Header references (one HEADER=PROJECT_VARIABLE per line)"
                  placeholder="Authorization=MY_PROJECT_AUTHORIZATION"
                  spellCheck={false}
                  value={draft.headers}
                  onChange={(event) => {
                    change({ headers: event.target.value });
                  }}
                />
              </>
            )}
            {error !== null && <FieldMessage>{error}</FieldMessage>}
            <div className="flex gap-2">
              <Button variant="primary" type="submit">
                {save.isPending ? 'Saving…' : 'Save server'}
              </Button>
              <Button
                onClick={() => {
                  setEditing(undefined);
                  setError(null);
                }}
              >
                Cancel
              </Button>
            </div>
          </fieldset>
        </form>
      )}
      {draft === undefined && error !== null && <FieldMessage>{error}</FieldMessage>}
    </TabScroll>
  );
}
