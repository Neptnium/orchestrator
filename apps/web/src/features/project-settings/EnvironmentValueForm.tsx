import {
  type EnvironmentVariable,
  type ExternalSecretProvider,
  ExternalSecretProviderSchema,
  ExternalSecretReferenceSchema,
  type PutSecretVariable,
  PutSecretVariableSchema,
} from '@app/protocol';
import { useId, useState } from 'react';
import { Button } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { TextField } from '../../ui/TextField';
import { OrganizationSelect } from '../organizations/fields';
import { EncryptionKeyHelp } from './EncryptionKeyHelp';
import { environmentMessage, escapeCancels, isKeyMissing, VALUE_FIELD } from './environment-fields';
import { newNameProblem, valueNote, valueProblem } from './environment-form';
import { FieldMessage } from './layout';
import { useUnsavedChanges } from './unsaved-changes';
import { schemaError } from './validation';

/** Props of {@link ValueForm}. */
interface ValueFormProps {
  /** Sends the write-only request directly, without putting it in the query cache. */
  save: (name: string, input: PutSecretVariable) => Promise<EnvironmentVariable>;
  /** Offers external providers when the project belongs to an organization. */
  allowReferences: boolean;
  /** The variable whose value is replaced, or null to add one. */
  replacing: string | null;
  /** Names the project already has. */
  existing: ReadonlySet<string>;
  /** Called with the saved variable (no value). */
  onSaved: (variable: EnvironmentVariable) => void;
  /** Closes the form. */
  onCancel: () => void;
}

/**
 * The form that adds a variable or replaces a value: a name (when adding),
 * a value field that starts empty, Save and Cancel. The value is cleared as
 * soon as it is sent.
 *
 * @param props - Project, mode, names and handlers.
 * @returns The form.
 */
export function ValueForm({
  save,
  allowReferences,
  replacing,
  existing,
  onSaved,
  onCancel,
}: ValueFormProps) {
  const [name, setName] = useState(replacing ?? '');
  const [value, setValue] = useState('');
  const [source, setSource] = useState<'sealed' | ExternalSecretProvider>('sealed');
  const [path, setPath] = useState('');
  const [key, setKey] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyMissing, setKeyMissing] = useState(false);
  const [pending, setPending] = useState(false);
  const valueId = useId();
  const noteId = useId();
  const note = valueNote(value);
  useUnsavedChanges(
    'environment.form',
    replacing === null ? 'the new variable' : replacing,
    value !== '' || path !== '' || key !== '' || (replacing === null && name !== ''),
  );

  const submit = async (): Promise<void> => {
    if (pending) return;
    const problem = replacing === null ? newNameProblem(name, existing) : null;
    setNameError(problem);
    const reference = { provider: source, path, key: key === '' ? undefined : key };
    const input = PutSecretVariableSchema.safeParse(
      source === 'sealed' ? { value } : { reference },
    );
    const invalid =
      source === 'sealed'
        ? valueProblem(value)
        : schemaError(ExternalSecretReferenceSchema, reference, 'a reference');
    setError(invalid);
    setKeyMissing(false);
    if (problem !== null || invalid !== null || !input.success) return;
    // The value leaves the form's state now: whatever the answer, it is not kept.
    setValue('');
    setPending(true);
    try {
      onSaved(await save(name, input.data));
    } catch (caught) {
      const noKey = isKeyMissing(caught);
      setKeyMissing(noKey);
      const message = environmentMessage(caught);
      setError(
        source === 'sealed'
          ? `${message} ${noKey ? 'Type the value again once the key is set.' : 'Type the value again to retry.'}`
          : message,
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      noValidate
      aria-label={replacing === null ? 'Add variable' : `Replace ${replacing}`}
      onKeyDown={escapeCancels(onCancel, pending)}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      className="flex flex-col gap-3 p-4"
    >
      {replacing === null ? (
        <TextField
          label="Name"
          disabled={pending}
          value={name}
          error={nameError}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          placeholder="GZCTF_TOKEN"
          onChange={(event) => {
            setName(event.target.value);
            setNameError(null);
          }}
          className="[&_input]:font-code [&_input]:text-mono mobile:[&_input]:h-10"
        />
      ) : (
        <p className="m-0 text-secondary text-ink-2">
          New value for <span className="mono text-ink">{replacing}</span>. The current value is
          never shown; saving replaces it.
        </p>
      )}
      {allowReferences && (
        <OrganizationSelect
          label="Source"
          value={source}
          disabled={pending}
          onChange={(event) => {
            const provider = ExternalSecretProviderSchema.safeParse(event.target.value);
            setSource(provider.success ? provider.data : 'sealed');
            setError(null);
            setKeyMissing(false);
            setValue('');
            setPath('');
            setKey('');
          }}
        >
          <option value="sealed">Stored value</option>
          <option value="vault">HashiCorp Vault</option>
          <option value="aws">AWS Secrets Manager</option>
        </OrganizationSelect>
      )}
      {source === 'sealed' ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={valueId} className="text-secondary font-medium text-ink-2">
            Value
          </label>
          <textarea
            id={valueId}
            rows={2}
            disabled={pending}
            value={value}
            autoFocus={replacing !== null}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="Written once, never shown again"
            aria-invalid={error === null ? undefined : true}
            aria-describedby={note === null && error === null ? undefined : noteId}
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
              setKeyMissing(false);
            }}
            className={cx(VALUE_FIELD, error === null ? 'border-line-strong' : 'border-red')}
          />
          <div id={noteId} className="flex flex-col gap-1">
            {error !== null && <FieldMessage>{error}</FieldMessage>}
            {note !== null && <FieldMessage tone={note.tone}>{note.text}</FieldMessage>}
          </div>
          {keyMissing && <EncryptionKeyHelp className="text-meta text-ink-2" />}
        </div>
      ) : (
        <>
          <TextField
            label={source === 'vault' ? 'Secret path' : 'Secret name'}
            hint="Relative to the organization’s UUID namespace."
            value={path}
            disabled={pending}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setPath(event.target.value);
              setError(null);
            }}
          />
          <TextField
            label={source === 'vault' ? 'Field key' : 'JSON field key (optional)'}
            value={key}
            disabled={pending}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setKey(event.target.value);
              setError(null);
            }}
          />
          {error !== null && <FieldMessage>{error}</FieldMessage>}
        </>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel} disabled={pending} className="h-[34px] mobile:h-10">
          Cancel
        </Button>
        <Button variant="primary" type="submit" disabled={pending} className="h-[34px] mobile:h-10">
          {pending ? 'Saving…' : replacing === null ? 'Save variable' : 'Save value'}
        </Button>
      </div>
    </form>
  );
}
