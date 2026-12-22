import {
  organizationNetworkPolicyPath,
  type UpdateNetworkPolicy,
  type PolicySettings,
  PolicySettingsSchema,
  ProjectMcpServersSchema,
  projectsCanAddHosts,
} from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type SubmitEvent } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { SettingsRow } from '../../ui/SettingsRow';
import { Textarea } from '../../ui/Textarea';
import { Toggle } from '../../ui/Toggle';
import { SettingsGroup } from '../instance-settings/SettingsGroup';
import type { SaveFeedback } from './AllowedHosts';
import { sessionKeys } from '../session/queries';

/**
 * Path of an organization's policy (`GET` and `PUT`, a full replacement).
 *
 * @param organizationId - The organization.
 * @returns The path.
 */
export function policiesPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/policies`;
}

/**
 * Query key of an organization's policy, shared with the Policies page so
 * a save here refreshes it there.
 *
 * @param organizationId - The organization.
 * @returns The key.
 */
export function policiesKey(organizationId: string) {
  return ['policies', organizationId] as const;
}

/**
 * Reads the MCP declarations typed as JSON.
 *
 * @param text - The field's text.
 * @returns The declarations, or the reason they cannot be used.
 */
function parseMcp(
  text: string,
): { value: NonNullable<UpdateNetworkPolicy['allowedMcpServers']> } | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text === '' ? '[]' : text) as unknown;
  } catch {
    return { error: 'The MCP servers are not valid JSON.' };
  }
  const parsed = ProjectMcpServersSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      error: `The MCP servers are not declarations${issue === undefined ? '' : `: ${issue.path.join('.')} ${issue.message}`}.`,
    };
  }
  return { value: parsed.data };
}

/**
 * Says what an MCP limit lets projects declare, in the "Advanced" summary.
 *
 * @param servers - The allowed declarations, or undefined for no limit.
 * @returns The sentence.
 */
function describeMcpLimit(servers: readonly unknown[] | undefined): string {
  if (servers === undefined) return 'Projects may declare any MCP server';
  if (servers.length === 0) return 'No MCP server allowed';
  return `${String(servers.length)} MCP ${servers.length === 1 ? 'server' : 'servers'} allowed`;
}

/**
 * The network rules of the organization's policy, for its projects: whether
 * they must run with restricted egress, whether they may add their own
 * hosts, and which MCP servers they may declare.
 *
 * @remarks
 * The form sends these three fields only: the server writes them into the
 * stored policy in one transaction, so a change made meanwhile on another
 * page (Policies) is kept.
 *
 * @param props - The organization and its policy settings.
 * @returns The settings group and its form.
 */
export function ProjectRulesForm({
  organizationId,
  settings,
  feedback,
  onFeedback,
}: {
  organizationId: string;
  settings: PolicySettings;
  /** The outcome of the last save, kept by the parent: a save remounts the form. */
  feedback: SaveFeedback | null;
  /** Records the outcome of a save. */
  onFeedback: (feedback: SaveFeedback | null) => void;
}) {
  const queryClient = useQueryClient();
  const mcpId = useId();
  const policy = settings.policy;
  const [requireRestricted, setRequireRestricted] = useState(
    policy.requireRestrictedEgress === true,
  );
  const [projectHosts, setProjectHosts] = useState(projectsCanAddHosts(policy));
  const [limitMcp, setLimitMcp] = useState(policy.allowedMcpServers !== undefined);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [mcp, setMcp] = useState(JSON.stringify(policy.allowedMcpServers ?? [], null, 2));

  const parsedMcp = limitMcp ? parseMcp(mcp) : null;
  const mcpProblem = parsedMcp !== null && 'error' in parsedMcp ? parsedMcp.error : null;
  // The summary of the closed "Advanced" says what the server enforces (the
  // saved limit), then a draft that differs from it, so neither hides.
  const draftMcp = !limitMcp
    ? undefined
    : parsedMcp !== null && 'value' in parsedMcp
      ? parsedMcp.value
      : null;
  const savedSummary = describeMcpLimit(policy.allowedMcpServers);
  const draftSummary =
    draftMcp === null
      ? null
      : JSON.stringify(draftMcp) === JSON.stringify(policy.allowedMcpServers)
        ? undefined
        : describeMcpLimit(draftMcp);

  const save = useMutation({
    mutationFn: (rules: UpdateNetworkPolicy) =>
      apiJson('PUT', organizationNetworkPolicyPath(organizationId), PolicySettingsSchema, rules),
    onSuccess: (saved) => {
      queryClient.setQueryData(policiesKey(organizationId), saved);
      void queryClient.invalidateQueries({ queryKey: ['policies'] });
      void queryClient.invalidateQueries({ queryKey: sessionKeys.drivers });
      onFeedback({ error: false, message: 'Project rules saved.' });
    },
    onError: (error) => {
      onFeedback({ error: true, message: errorMessage(error) });
    },
  });

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mcpProblem !== null) return;
    onFeedback(null);
    save.mutate({
      requireRestrictedEgress: requireRestricted,
      allowedExtraHosts: projectHosts ? null : [],
      allowedMcpServers: parsedMcp !== null && 'value' in parsedMcp ? parsedMcp.value : null,
    });
  };

  const blocked = settings.affectedProjects.length;
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-3" aria-label="Project rules">
      <SettingsGroup title="Project rules">
        <SettingsRow
          label="Require restricted egress"
          description="Sessions of this organization's projects start only in restricted egress mode."
          control={({ labelId, descriptionId }) => (
            <Toggle
              checked={requireRestricted}
              onCheckedChange={setRequireRestricted}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              disabled={save.isPending}
              touchTarget
            />
          )}
        />
        <SettingsRow
          label="Projects can add their own hosts"
          description="On: a project adds hosts its restricted sandboxes may reach, in its settings. Off: projects reach the allowed hosts above, the git hosts and their repository only."
          control={({ labelId, descriptionId }) => (
            <Toggle
              checked={projectHosts}
              onCheckedChange={setProjectHosts}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              disabled={save.isPending}
              touchTarget
            />
          )}
        />
      </SettingsGroup>
      <details
        className="min-w-0"
        open={advancedOpen}
        onToggle={(event) => {
          setAdvancedOpen(event.currentTarget.open);
        }}
      >
        <summary className="cursor-pointer px-4 text-ui text-ink-2 mobile:py-2.5">
          Advanced <span className="text-secondary text-ink-3">· {savedSummary}</span>
          {draftSummary === null ? (
            <span className="text-secondary text-red">
              {' · Not saved: the MCP servers are not valid JSON'}
            </span>
          ) : (
            draftSummary !== undefined && (
              <span className="text-secondary text-ink-3">
                {` · Not saved: ${draftSummary.charAt(0).toLowerCase()}${draftSummary.slice(1)}`}
              </span>
            )
          )}
        </summary>
        <div className="mt-2.5">
          <SettingsGroup title="MCP servers">
            <SettingsRow
              label="Limit the MCP servers"
              description="Off: a project may declare any MCP server."
              control={({ labelId, descriptionId }) => (
                <Toggle
                  checked={limitMcp}
                  onCheckedChange={setLimitMcp}
                  aria-labelledby={labelId}
                  aria-describedby={descriptionId}
                  disabled={save.isPending}
                  touchTarget
                />
              )}
            />
            {limitMcp && (
              <div className="flex flex-col gap-2 py-3">
                <Textarea
                  id={mcpId}
                  label="MCP servers allowed (JSON)"
                  value={mcp}
                  onChange={(event) => {
                    setMcp(event.target.value);
                  }}
                  rows={6}
                  spellCheck={false}
                  aria-invalid={mcpProblem !== null}
                  aria-describedby={`${mcpId}-hint`}
                  className="[&_textarea]:font-mono"
                />
                <p id={`${mcpId}-hint`} className="m-0 text-secondary text-ink-3">
                  Copy each full declaration from a project&rsquo;s MCP servers. A project may
                  declare only one of these, exactly; an empty list allows none.
                </p>
                {mcpProblem !== null && (
                  <p role="alert" className="m-0 text-secondary text-red">
                    {mcpProblem}
                  </p>
                )}
              </div>
            )}
          </SettingsGroup>
        </div>
      </details>
      {blocked > 0 && (
        <p className="m-0 text-secondary text-caution">
          {blocked === 1 ? '1 project does' : `${String(blocked)} projects do`} not follow the
          organization&rsquo;s policy: their new sessions are refused.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" disabled={save.isPending || mcpProblem !== null}>
          {save.isPending ? 'Saving…' : 'Save project rules'}
        </Button>
        {feedback !== null && (
          <p
            role={feedback.error ? 'alert' : 'status'}
            className={feedback.error ? 'm-0 text-red' : 'm-0 text-ink-2'}
          >
            {feedback.message}
          </p>
        )}
      </div>
    </form>
  );
}
