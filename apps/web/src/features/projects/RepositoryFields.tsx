import {
  type AddProjectRepository,
  type ProjectRepositoryOption,
  repositoryFromPath,
} from '@app/protocol';
import { useId } from 'react';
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
            className="h-9 rounded-control border border-line bg-surface px-2.5 text-ink"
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
        disabled={disabled}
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
      <div className="grid grid-cols-2 gap-3 mobile:grid-cols-1">
        <TextField
          label="Default branch (optional)"
          value={draft.defaultBranch}
          placeholder="Automatic"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => {
            onChange({ ...draft, defaultBranch: event.target.value });
          }}
        />
        <TextField
          label="Workspace folder (optional)"
          value={draft.folderName}
          placeholder="Repository name"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => {
            onChange({ ...draft, folderName: event.target.value });
          }}
        />
      </div>
    </div>
  );
}
