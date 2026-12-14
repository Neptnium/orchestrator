import {
  builtInAgentInstructions,
  organizationAgentInstructionsPath,
  OrganizationAgentInstructionsSchema,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import { meQuery } from '../auth/queries';
import { useOrganizationAccess } from '../organizations/access';
import { FieldMessage } from '../project-settings/layout';
import { InstanceSettingsLayout } from './InstanceSettingsLayout';

function AgentInstructionsEditor({ organizationId }: { organizationId: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const client = useQueryClient();
  const path = organizationAgentInstructionsPath(organizationId);
  const queryKey = ['organizations', organizationId, 'agent-instructions'] as const;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      apiJson('GET', path, OrganizationAgentInstructionsSchema, undefined, signal),
  });
  const save = useMutation({
    mutationFn: (markdown: string) =>
      apiJson('PUT', path, OrganizationAgentInstructionsSchema, { markdown }),
    onSuccess: (saved) => {
      client.setQueryData(queryKey, saved);
      setDraft(null);
    },
  });
  if (query.data === undefined) {
    return query.isError ? (
      <FieldMessage>{errorMessage(query.error)}</FieldMessage>
    ) : (
      <p role="status" className="text-ink-2">
        Loading instructions…
      </p>
    );
  }
  const value = draft ?? query.data.markdown;
  const valid = OrganizationAgentInstructionsSchema.safeParse({ markdown: value });
  const canSave = valid.success && value !== query.data.markdown && !save.isPending;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) save.mutate(value);
      }}
    >
      <Textarea
        label="Organization instructions (Markdown)"
        value={value}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
        }}
        disabled={save.isPending}
        rows={9}
      />
      {!valid.success && <FieldMessage>{valid.error.issues[0]?.message}</FieldMessage>}
      {save.isError && <FieldMessage>{errorMessage(save.error)}</FieldMessage>}
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" touchTarget disabled={!canSave}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
        {save.isSuccess && draft === null && (
          <span role="status" className="text-ink-2">
            Saved
          </span>
        )}
      </div>
    </form>
  );
}

/**
 * Organization-only editor for the Markdown included in new agent sessions.
 * @returns The settings page or an access message for a direct non-admin visit.
 */
export function AgentInstructionsPage() {
  const { data: account } = useQuery(meQuery());
  const organizationId = account?.currentOrganization?.id;
  const access = useOrganizationAccess(undefined);
  const allowed =
    organizationId !== undefined && access('organization.agent_instructions.read') === null;
  return (
    <InstanceSettingsLayout
      title="Agent instructions"
      description={
        allowed
          ? 'Shared instructions for Claude Code and Codex. Changes apply to new sessions.'
          : undefined
      }
    >
      {allowed ? (
        <>
          <AgentInstructionsEditor key={organizationId} organizationId={organizationId} />
          <details className="rounded-control border border-line p-3">
            <summary className="cursor-pointer">Built-in instructions</summary>
            <h3 className="mb-1 text-ui">Orchestrator</h3>
            <pre className="mt-0 whitespace-pre-wrap text-meta text-ink-2">
              {builtInAgentInstructions('orchestrator')}
            </pre>
            <h3 className="mb-1 text-ui">Worker</h3>
            <pre className="m-0 whitespace-pre-wrap text-meta text-ink-2">
              {builtInAgentInstructions('worker')}
            </pre>
          </details>
        </>
      ) : (
        <p role="status" className="text-ink-2">
          Organization administrator access is required.
        </p>
      )}
    </InstanceSettingsLayout>
  );
}
