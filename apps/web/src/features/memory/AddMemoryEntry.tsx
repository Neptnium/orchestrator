import { MEMORY_KINDS, MemoryTextSchema, type MemoryKind } from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import { FieldMessage } from '../project-settings/layout';
import { createMemoryEntry } from './api';
import { MEMORY_KIND_LABELS } from './labels';
import { MEMORY_QUERY_KEY } from './queries';
import { SelectField } from './SelectField';

/**
 * A member's form to add an entry to a project's memory, active at once.
 *
 * @param props - The project.
 * @returns The form.
 */
export function AddMemoryEntry({ projectId }: { projectId: string }) {
  const client = useQueryClient();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<MemoryKind>('convention');
  const [touched, setTouched] = useState(false);
  const add = useMutation({
    mutationFn: () => createMemoryEntry(projectId, { text, kind }),
    onSuccess: async () => {
      setText('');
      setTouched(false);
      await client.invalidateQueries({ queryKey: MEMORY_QUERY_KEY });
    },
  });
  const valid = MemoryTextSchema.safeParse(text);
  return (
    <form
      aria-label="Add an entry"
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (valid.success) add.mutate();
      }}
    >
      <Textarea
        label="New entry"
        placeholder="Run pnpm test:integration with Docker running; the Redis tests need it."
        value={text}
        rows={3}
        disabled={add.isPending}
        onChange={(event) => {
          setText(event.currentTarget.value);
        }}
      />
      {touched && !valid.success && <FieldMessage>{valid.error.issues[0]?.message}</FieldMessage>}
      <div className="flex flex-wrap items-end gap-3">
        <SelectField
          label="Kind"
          value={kind}
          disabled={add.isPending}
          onChange={(value) => {
            setKind(value as MemoryKind);
          }}
        >
          {MEMORY_KINDS.map((option) => (
            <option key={option} value={option}>
              {MEMORY_KIND_LABELS[option]}
            </option>
          ))}
        </SelectField>
        <Button type="submit" variant="primary" touchTarget disabled={add.isPending}>
          {add.isPending ? 'Adding' : 'Add entry'}
        </Button>
      </div>
      {add.isError && <FieldMessage>{errorMessage(add.error)}</FieldMessage>}
    </form>
  );
}
