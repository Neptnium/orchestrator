import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { FieldMessage } from '../project-settings/layout';
import { organizationErrorText } from './api';
import { useId, type ComponentPropsWithoutRef } from 'react';

/**
 * A labelled native select styled like the other settings inputs.
 *
 * @param props - The label and native select properties.
 * @returns The labelled select.
 */
export function OrganizationSelect({
  label,
  children,
  hiddenLabel,
  ...props
}: ComponentPropsWithoutRef<'select'> & { label: string; hiddenLabel?: boolean }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label
        htmlFor={id}
        className={hiddenLabel ? 'sr-only' : 'text-secondary font-medium text-ink-2'}
      >
        {label}
      </label>
      <select
        id={id}
        className="h-[34px] w-full min-w-0 rounded-control border border-input-stroke bg-surface px-2.5 text-ui text-ink mobile:h-11"
        {...props}
      >
        {children}
      </select>
    </div>
  );
}

/**
 * Loading and retry states shared by organization lists.
 *
 * @param props - List label, error and retry handler.
 * @returns The spinner or retry message.
 */
export function OrganizationListState({
  label,
  error,
  retry,
}: {
  label: string;
  error: unknown;
  retry: () => void;
}) {
  return error === null ? (
    <Spinner label={`Loading ${label}`} />
  ) : (
    <div className="flex flex-col items-start gap-2">
      <FieldMessage>
        Could not load {label}. {organizationErrorText(error)}
      </FieldMessage>
      <Button touchTarget onClick={retry}>
        Try again
      </Button>
    </div>
  );
}
