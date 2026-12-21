import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { cx } from '../../ui/cx';
import { TextField } from '../../ui/TextField';
import { SettingsIcon } from './SettingsIcon';
import { useUnsavedChanges } from './unsaved-changes';

/** Props of {@link PencilButton}. */
export interface PencilButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'children'> {
  /** Accessible name ("Rename project", "Replace GZCTF_TOKEN"). */
  label: string;
  /** `row`: 28px ink-3 with a 14px icon (General rows); `list`: 30px ink-2 (list rows). */
  variant?: 'row' | 'list';
}

/**
 * The pencil icon button of the settings mockups, with the look of
 * `IconButton` (SPEC's icon set has no pencil).
 *
 * @param props - Accessible name, variant and native button props.
 * @returns The button.
 */
export function PencilButton({
  label,
  variant = 'row',
  type = 'button',
  className,
  ...rest
}: PencilButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      className={cx(
        'hov inline-flex flex-none items-center justify-center rounded-control border-0 bg-transparent disabled:text-ink-4 mobile:size-10',
        variant === 'row' ? 'size-7 text-ink-3' : 'size-[30px] text-ink-2',
        className,
      )}
      {...rest}
    >
      <SettingsIcon name="pencil" size={variant === 'row' ? 14 : 16} />
    </button>
  );
}

/** Props of {@link SettingRow}. */
export interface SettingRowProps {
  /** Setting name, 14px ink. */
  label: ReactNode;
  /** Explanation under the name, 13/18 ink-3. */
  description?: ReactNode;
  /** Id of the label, for the control's `aria-labelledby`. */
  labelId?: string;
  /** The value and its controls, pushed right. */
  children: ReactNode;
  /** Message under the row (an error of the last save). */
  message?: ReactNode;
  /** Wider gap and padding of the toggle rows (24px, 12px). */
  roomy?: boolean;
}

/**
 * Settings row of SPEC.md as the settings mockups draw it: at least 56px,
 * hairline underneath except for the last row of its section, name and
 * description on the left, value and controls on the right (below them on
 * phones when they do not fit).
 *
 * @param props - Label, description, control and message.
 * @returns The row.
 */
export function SettingRow({
  label,
  description,
  labelId,
  children,
  message,
  roomy = false,
}: SettingRowProps) {
  return (
    <div className="border-b border-line last-of-type:border-b-0">
      <div
        className={cx(
          'flex min-h-14 flex-wrap items-center',
          roomy ? 'gap-x-6 gap-y-2 py-3' : 'gap-x-4 gap-y-2 py-2.5',
        )}
      >
        <div className="flex max-w-[580px] min-w-0 flex-col gap-0.5">
          <span id={labelId} className="text-ui text-ink">
            {label}
          </span>
          {description !== undefined && (
            <span className="text-secondary text-ink-3">{description}</span>
          )}
        </div>
        <div className="ml-auto flex max-w-full min-w-0 items-center gap-1">{children}</div>
      </div>
      {message !== undefined && message !== null && <div className="pb-2.5">{message}</div>}
    </div>
  );
}

/** Props of {@link InlineEditor}. */
export interface InlineEditorProps {
  /** Accessible name of the field (the row's label). */
  label: string;
  /** Key of the editor in the pending edits. */
  unsavedKey: string;
  /** What the pending edit is about, for the confirmation ("the project name"). */
  unsavedLabel: string;
  /** Value saved now, to tell whether the draft changed. */
  saved: string;
  /** Draft to start from (the saved value, or a refused attempt). */
  initial: string;
  /** Error to show at first (why the last attempt was refused), or null. */
  initialError?: string | null;
  /** Checks a draft; returns the message, or null when it can be saved. */
  validate: (value: string) => string | null;
  /** Saves a valid draft that differs from the saved value. */
  onSubmit: (value: string) => void;
  /** Leaves without saving (Cancel, Escape, or Save with nothing changed). */
  onCancel: () => void;
  /** Use the code font (branches, prefixes). */
  mono?: boolean;
  /** Placeholder of the field. */
  placeholder?: string;
}

/**
 * The editor a pencil opens in a settings row: the field, Save and Cancel.
 * Enter saves, Escape cancels (without closing the modal), and an edit that
 * changes the value counts as unsaved until then.
 *
 * @param props - Field label, values, validation and handlers.
 * @returns The form.
 */
export function InlineEditor({
  label,
  unsavedKey,
  unsavedLabel,
  saved,
  initial,
  initialError = null,
  validate,
  onSubmit,
  onCancel,
  mono = false,
  placeholder,
}: InlineEditorProps) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(initialError);
  const fieldId = useId();
  useUnsavedChanges(unsavedKey, unsavedLabel, draft !== saved);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Escape') return;
    // Handled here: the modal's Escape must not close it with the edit open.
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (draft === saved) {
          onCancel();
          return;
        }
        const message = validate(draft);
        if (message !== null) {
          setError(message);
          return;
        }
        onSubmit(draft);
      }}
      className="flex w-[min(420px,100%)] flex-wrap items-start gap-2"
    >
      <TextField
        id={fieldId}
        label={label}
        hideLabel
        value={draft}
        placeholder={placeholder}
        error={error}
        autoFocus
        autoComplete="off"
        spellCheck={false}
        onKeyDown={onKeyDown}
        onChange={(event) => {
          setDraft(event.target.value);
          setError(null);
        }}
        className={cx(
          'min-w-[160px] flex-1 mobile:[&_input]:h-10',
          mono && '[&_input]:font-code [&_input]:text-mono',
        )}
      />
      <Button variant="primary" type="submit" className="h-[34px] mobile:h-10">
        Save
      </Button>
      <Button onClick={onCancel} className="h-[34px] mobile:h-10">
        Cancel
      </Button>
    </form>
  );
}

/** A refused attempt to show in a reopened row editor. */
export interface RefusedEdit {
  /** What the user tried to save. */
  draft: string;
  /** Why it was refused. */
  error: string;
}

/**
 * State of a row edited with a pencil: closed, open on a draft, or reopened
 * after a refusal. Focus goes back to the pencil when the editor closes.
 *
 * @returns The state, its setter and the pencil's ref.
 */
export function useRowEditor() {
  const [editing, setEditing] = useState<RefusedEdit | 'open' | null>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && editing === null) pencil.current?.focus();
    wasEditing.current = editing !== null;
  }, [editing]);
  return { editing, setEditing, pencil };
}

/**
 * Saving indicator after a row's value while its change is sent.
 *
 * @param props - Whether a save runs.
 * @returns The spinner, or nothing.
 */
export function SavingIndicator({ pending }: { pending: boolean }) {
  return pending ? <Spinner size={12} tone="idle" label="Saving" className="mx-1" /> : null;
}
