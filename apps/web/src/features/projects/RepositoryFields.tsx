import {
  type AddProjectRepository,
  type ProjectRepositoryOption,
  repositoryFromPath,
} from '@app/protocol';
import { useId, type ReactNode, type RefObject } from 'react';
import { cx } from '../../ui/cx';
import { TextField } from '../../ui/TextField';

/** Editable fields for a new checkout. */
export interface RepositoryDraft {
  connectionId: string;
  address: string;
  defaultBranch: string;
  folderName: string;
}

/** Initial values of a new checkout. */
export const EMPTY_REPOSITORY_DRAFT: Readonly<RepositoryDraft> = {
  connectionId: '',
  address: '',
  defaultBranch: '',
  folderName: '',
};

/**
 * Turns a pasted URL or a name on a selected connection into a checkout request.
 * @param draft - Editable fields.
 * @param options - Available connections.
 * @returns The request, for validation with the protocol schema.
 */
export function repositoryRequest(
  draft: RepositoryDraft,
  options: readonly ProjectRepositoryOption[],
): AddProjectRepository {
  const connection = options.find(({ connectionId }) => connectionId === draft.connectionId);
  const address = draft.address.trim();
  const safePath = address
    .split('/')
    .every((part) => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..');
  const path = safePath ? repositoryFromPath(address) : null;
  const repoUrl =
    draft.connectionId === ''
      ? address
      : connection === undefined || path === null
        ? ''
        : `${connection.repositoryOrigin}/${path.owner}/${path.name}`;
  const defaultBranch = draft.defaultBranch.trim();
  const folderName = draft.folderName.trim();
  return {
    repoUrl,
    ...(connection === undefined ? {} : { connectionId: connection.connectionId }),
    ...(defaultBranch === '' ? {} : { defaultBranch }),
    ...(folderName === '' ? {} : { folderName }),
  };
}

/** Props of the repository inputs shared by project creation and settings. */
interface RepositoryFieldsProps {
  draft: RepositoryDraft;
  options: readonly ProjectRepositoryOption[];
  onChange: (draft: RepositoryDraft) => void;
  error?: string | undefined;
  disabled?: boolean | undefined;
  addressRef?: RefObject<HTMLInputElement | null> | undefined;
  afterAddress?: ReactNode;
  branchError?: string | undefined;
  folderError?: string | undefined;
  hideFolder?: boolean;
  touchTargets?: boolean;
}

/**
 * Shows a plain URL input or a repository-name picker for the selected connection.
 * @param props - Draft, connection choices and validation state.
 * @returns Repository input fields.
 */
export function RepositoryFields({
  draft,
  options,
  onChange,
  error,
  disabled,
  addressRef,
  afterAddress,
  branchError,
  folderError,
  hideFolder = false,
  touchTargets = false,
}: RepositoryFieldsProps) {
  const listId = useId();
  const connection = options.find(({ connectionId }) => connectionId === draft.connectionId);
  const connected = draft.connectionId !== '';
  return (
    <div className="flex flex-col gap-3">
      {options.length > 0 && (
        <label className="flex flex-col gap-1.5 text-secondary">
          Source control
          <select
            className={cx(
              'h-9 min-w-0 rounded-control border border-line bg-surface px-2.5 text-ink',
              touchTargets && 'mobile:h-10',
            )}
            value={draft.connectionId}
            disabled={disabled}
            onChange={(event) => {
              onChange({ ...draft, connectionId: event.target.value, address: '' });
            }}
          >
            <option value="">Repository URL</option>
            {options.map((option) => (
              <option key={option.connectionId} value={option.connectionId}>
                {option.displayName}
              </option>
            ))}
          </select>
        </label>
      )}
      <TextField
        ref={addressRef}
        label={connected ? 'Repository full name' : 'Repository'}
        required
        type={connected ? 'text' : 'url'}
        inputMode={connected ? 'text' : 'url'}
        list={connected ? listId : undefined}
        value={draft.address}
        error={error ?? null}
        autoCapitalize="off"
        spellCheck={false}
        autoCorrect="off"
        autoComplete="off"
        disabled={disabled}
        className={touchTargets ? 'mobile:[&_input]:h-10' : undefined}
        placeholder={connected ? 'owner/repository' : 'https://github.com/owner/repository.git'}
        onChange={(event) => {
          onChange({ ...draft, address: event.target.value });
        }}
      />
      {connected && (
        <datalist id={listId}>
          {connection?.repositories.map((repository) => (
            <option key={repository} value={repository} />
          ))}
        </datalist>
      )}
      {afterAddress}
      <div className={hideFolder ? undefined : 'grid grid-cols-2 gap-3 mobile:grid-cols-1'}>
        <TextField
          label="Default branch (optional)"
          value={draft.defaultBranch}
          placeholder="Automatic"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
          error={branchError ?? null}
          className={touchTargets ? 'mobile:[&_input]:h-10' : undefined}
          onChange={(event) => {
            onChange({ ...draft, defaultBranch: event.target.value });
          }}
        />
        {!hideFolder && (
          <RepositoryFolderField
            value={draft.folderName}
            disabled={disabled}
            error={folderError}
            touchTarget={touchTargets}
            onChange={(folderName) => {
              onChange({ ...draft, folderName });
            }}
          />
        )}
      </div>
    </div>
  );
}

/** Props of the workspace folder input. */
interface RepositoryFolderFieldProps {
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  disabled?: boolean | undefined;
  touchTarget?: boolean;
}

/**
 * Renders the workspace folder override, which can sit apart from the repository source.
 * @param props - Folder name, change handler and validation state.
 * @returns The workspace folder input.
 */
export function RepositoryFolderField({
  value,
  onChange,
  error,
  disabled,
  touchTarget = false,
}: RepositoryFolderFieldProps) {
  return (
    <TextField
      label="Workspace folder (optional)"
      value={value}
      placeholder="Repository name"
      autoCapitalize="off"
      spellCheck={false}
      disabled={disabled}
      error={error ?? null}
      className={touchTarget ? 'mobile:[&_input]:h-10' : undefined}
      onChange={(event) => {
        onChange(event.target.value);
      }}
    />
  );
}
