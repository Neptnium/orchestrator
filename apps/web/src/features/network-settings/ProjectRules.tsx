import {
  MAX_PROJECT_EGRESS_HOSTS,
  type OrganizationPolicy,
  type PolicySettings,
  PolicySettingsSchema,
  ProjectMcpServersSchema,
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
import { invalidRulesMessage, parseRulesText } from './rules-text';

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
): { value: OrganizationPolicy['allowedMcpServers'] } | { error: string } {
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
 * The network rules of the organization's policy, for its projects: whether
 * they must run with restricted egress, which hosts they may add, and which
 * MCP servers they may declare.
 *
 * @remarks
 * The policy route replaces the whole policy: the form sends the policy it
 * read with these three fields changed.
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
  const hostsId = useId();
  const mcpId = useId();
  const policy = settings.policy;
  const [requireRestricted, setRequireRestricted] = useState(
    policy.requireRestrictedEgress === true,
  );
  const [limitHosts, setLimitHosts] = useState(policy.allowedExtraHosts !== undefined);
  const [hosts, setHosts] = useState((policy.allowedExtraHosts ?? []).join('\n'));
  const [limitMcp, setLimitMcp] = useState(policy.allowedMcpServers !== undefined);
  const [mcp, setMcp] = useState(JSON.stringify(policy.allowedMcpServers ?? [], null, 2));

  const parsedHosts = parseRulesText(hosts);
  const hostsProblem = !limitHosts
    ? null
    : (invalidRulesMessage(parsedHosts.invalid) ??
      (parsedHosts.rules.length > MAX_PROJECT_EGRESS_HOSTS
        ? `At most ${String(MAX_PROJECT_EGRESS_HOSTS)} rules.`
        : null));
  const parsedMcp = limitMcp ? parseMcp(mcp) : null;
  const mcpProblem = parsedMcp !== null && 'error' in parsedMcp ? parsedMcp.error : null;

  const save = useMutation({
    mutationFn: (next: OrganizationPolicy) =>
      apiJson('PUT', policiesPath(organizationId), PolicySettingsSchema, next),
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
    if (hostsProblem !== null || mcpProblem !== null) return;
    onFeedback(null);
    const {
      requireRestrictedEgress: _restricted,
      allowedExtraHosts: _hosts,
      allowedMcpServers: _mcp,
      ...rest
    } = policy;
    save.mutate({
      ...rest,
      ...(requireRestricted ? { requireRestrictedEgress: true } : {}),
      ...(limitHosts ? { allowedExtraHosts: parsedHosts.rules } : {}),
      ...(parsedMcp !== null && 'value' in parsedMcp ? { allowedMcpServers: parsedMcp.value } : {}),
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
          label="Limit the hosts projects add"
          description="Off: a project may add any host to what its sandboxes reach."
          control={({ labelId, descriptionId }) => (
            <Toggle
              checked={limitHosts}
              onCheckedChange={setLimitHosts}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              disabled={save.isPending}
              touchTarget
            />
          )}
        />
        {limitHosts && (
          <div className="flex flex-col gap-2 border-b border-line py-3">
            <Textarea
              id={hostsId}
              label="Hosts projects may add"
              value={hosts}
              onChange={(event) => {
                setHosts(event.target.value);
              }}
              rows={Math.min(10, Math.max(3, parsedHosts.rules.length + 1))}
              spellCheck={false}
              aria-invalid={hostsProblem !== null}
              aria-describedby={`${hostsId}-hint`}
              placeholder={'*.example.com\npkgs.example.com'}
              className="[&_textarea]:font-mono"
            />
            <p id={`${hostsId}-hint`} className="m-0 text-secondary text-ink-3">
              One rule per line. A project&rsquo;s host must match one of them; none allows no
              additions.
            </p>
            {hostsProblem !== null && (
              <p role="alert" className="m-0 text-secondary text-red">
                {hostsProblem}
              </p>
            )}
          </div>
        )}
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
              Copy each full declaration from a project&rsquo;s MCP servers. A project may declare
              only one of these, exactly; an empty list allows none.
            </p>
            {mcpProblem !== null && (
              <p role="alert" className="m-0 text-secondary text-red">
                {mcpProblem}
              </p>
            )}
          </div>
        )}
      </SettingsGroup>
      {blocked > 0 && (
        <p className="m-0 text-secondary text-caution">
          {blocked === 1 ? '1 project does' : `${String(blocked)} projects do`} not follow the
          organization&rsquo;s policy: their new sessions are refused.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          variant="primary"
          disabled={save.isPending || hostsProblem !== null || mcpProblem !== null}
        >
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
