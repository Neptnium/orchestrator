import {
  ProjectSandboxImageSchema,
  SandboxRegistryStatusSchema,
  sandboxImageRegistry,
  type Project,
  type ProjectSandboxImage,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { apiJson, apiVoid, errorMessage } from '../../../lib/http';
import { Button } from '../../../ui/Button';
import { InheritedField } from '../../../ui/InheritedField';
import { Select } from '../../../ui/Select';
import { TextField } from '../../../ui/TextField';
import { SERVER_DEFAULT } from '../inherited';
import { FieldMessage, SectionTitle } from '../layout';
import { sameValue, useProjectPatch } from '../project-patch';
import { useUnsavedChanges } from '../unsaved-changes';

type SourceKind = ProjectSandboxImage['kind'] | 'default';

function RegistryLogin({ projectId, registry }: { projectId: string; registry: string }) {
  const path = `/api/projects/${encodeURIComponent(projectId)}/sandbox-registry/${encodeURIComponent(registry)}`;
  const status = useQuery({
    queryKey: ['sandbox-registry', projectId, registry],
    queryFn: () => apiJson('GET', path, SandboxRegistryStatusSchema),
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setPending(true);
    setError(null);
    try {
      await apiJson('PUT', path, SandboxRegistryStatusSchema, {
        username: fields.get('username'),
        password: fields.get('password'),
      });
      await status.refetch();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      form.reset();
      setPending(false);
    }
  };
  const remove = async () => {
    setPending(true);
    setError(null);
    try {
      await apiVoid('DELETE', path);
      await status.refetch();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <details className="text-secondary">
      <summary className="cursor-pointer">
        Registry login for {registry}
        {status.data?.configured === true ? ' (saved)' : ''}
      </summary>
      <form className="mt-2 grid gap-2" onSubmit={(event) => void save(event)}>
        <TextField
          label="Registry username"
          name="username"
          required
          autoComplete="off"
          disabled={pending}
        />
        <TextField
          label="Registry password or token"
          name="password"
          type="password"
          required
          autoComplete="new-password"
          disabled={pending}
        />
        {(error !== null || status.isError) && (
          <FieldMessage>{error ?? errorMessage(status.error)}</FieldMessage>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending}>
            Save login
          </Button>
          {status.data?.configured === true && (
            <Button type="button" disabled={pending} onClick={() => void remove()}>
              Clear login
            </Button>
          )}
        </div>
      </form>
    </details>
  );
}

/**
 * Project image selection and write-only login for the selected image's registry.
 * @param props - Project and its saved settings.
 * @returns The Sandbox image section of project settings.
 */
export function SandboxImageSection({
  project,
  first = false,
}: {
  project: Project;
  first?: boolean;
}) {
  const saved = project.settings.sandboxImage;
  const [edit, setEdit] = useState<{ kind: SourceKind; value: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const patch = useProjectPatch(project.id);
  const kind = edit?.kind ?? saved?.kind ?? 'default';
  const value = edit?.value ?? (saved?.kind === 'image' ? saved.reference : (saved?.path ?? ''));
  const draft =
    kind === 'default'
      ? null
      : kind === 'image'
        ? { kind, reference: value.trim() }
        : { kind, path: value.trim() };
  const changed = !sameValue(draft, saved);
  useUnsavedChanges('general.sandboxImage', 'the sandbox image', changed);
  const registry = saved?.kind === 'image' ? sandboxImageRegistry(saved.reference) : null;
  return (
    <section aria-label="Sandbox image">
      <SectionTitle first={first}>Sandbox image</SectionTitle>
      <form
        className="my-3 grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = ProjectSandboxImageSchema.nullable().safeParse(draft);
          if (!parsed.success) {
            setError(parsed.error.issues[0]?.message ?? 'Enter a valid sandbox image');
            return;
          }
          setError(null);
          patch.mutate(
            { settings: { sandboxImage: parsed.data } },
            {
              onSuccess: () => {
                setEdit(null);
              },
            },
          );
        }}
      >
        <label className="flex flex-wrap items-center gap-2 text-secondary">
          Image source
          <Select
            value={kind}
            disabled={patch.isPending}
            onChange={(event) => {
              const next = event.target.value as SourceKind;
              setEdit({ kind: next, value: next === 'dockerfile' ? 'Dockerfile' : '' });
              setError(null);
              patch.reset();
            }}
          >
            <option value="default">Server default</option>
            <option value="image">Registry image</option>
            <option value="dockerfile">Repository Dockerfile</option>
          </Select>
        </label>
        {kind !== 'default' && (
          <TextField
            label={kind === 'image' ? 'Image reference' : 'Dockerfile path'}
            value={value}
            disabled={patch.isPending}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setEdit({ kind, value: event.target.value });
              setError(null);
              patch.reset();
            }}
          />
        )}
        {edit === null && (
          <InheritedField
            source={SERVER_DEFAULT}
            overridden={saved !== null}
            resetting={patch.isPending}
            resetLabel="Reset the sandbox image to inherited"
            onReset={() => {
              setError(null);
              patch.mutate({ settings: { sandboxImage: null } });
            }}
          />
        )}
        {(error !== null || patch.isError) && (
          <FieldMessage>{error ?? errorMessage(patch.error)}</FieldMessage>
        )}
        {changed && (
          <div>
            <Button type="submit" variant="primary" disabled={patch.isPending}>
              Save sandbox image
            </Button>
          </div>
        )}
      </form>
      {registry !== null && (
        <RegistryLogin key={registry} projectId={project.id} registry={registry} />
      )}
    </section>
  );
}
