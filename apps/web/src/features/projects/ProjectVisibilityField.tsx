import type { ProjectVisibility } from '@app/protocol';
import { useId } from 'react';

const descriptions = {
  public: 'Everyone in the organization can access this project.',
  private: 'Selected members and organization owners and admins can access this project.',
};

/** Props of the shared project visibility controls. */
export interface ProjectVisibilityFieldProps {
  value: ProjectVisibility;
  onChange: (value: ProjectVisibility) => void;
  disabled?: boolean;
}

/**
 * Renders the project's two visibility options and their audience.
 * @param props - Selected option, change handler and disabled state.
 * @returns The labeled radio group.
 */
export function ProjectVisibilityField({ value, onChange, disabled }: ProjectVisibilityFieldProps) {
  const name = useId();
  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
      <legend className="mb-2 p-0 text-secondary font-medium text-ink-2">Visibility</legend>
      {(['public', 'private'] as const).map((visibility) => (
        <label
          key={visibility}
          className="flex items-start gap-2 rounded-control border border-line px-3 py-2"
        >
          <input
            type="radio"
            name={name}
            value={visibility}
            className="mt-1"
            checked={value === visibility}
            onChange={() => {
              onChange(visibility);
            }}
            aria-describedby={`${name}-${visibility}`}
          />
          <span>
            <span className="block text-ui font-medium">
              {visibility === 'public' ? 'Public' : 'Private'}
            </span>
            <span id={`${name}-${visibility}`} className="block text-secondary text-ink-3">
              {descriptions[visibility]}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
