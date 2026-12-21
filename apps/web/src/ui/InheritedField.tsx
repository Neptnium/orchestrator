import type { MouseEvent, ReactNode } from 'react';
import { Button } from './Button';
import { cx } from './cx';

/*
 * A setting a scope may leave empty to inherit a value set elsewhere (a
 * project field that falls back to the organization or the server). The
 * field says so in plain words: the inherited value, where it comes from and
 * a link to the page that sets it; once the scope sets its own value, a
 * "Reset to inherited" action clears it. docs/design/v2/SPEC.md,
 * "Inherited field".
 */

/** Link to the page that sets an inherited value. */
export interface InheritedLink {
  /** URL of the page. */
  href: string;
  /** Name of the page as the navigation shows it ("Settings › Organization › Policies"). */
  label: string;
  /**
   * Client-side navigation for a plain click (no modifier key, main button).
   * Without it the browser follows the link.
   */
  onNavigate?: (href: string) => void;
}

/** Where an inherited value comes from. */
export interface InheritedSource {
  /** The level that sets it, in plain words ("Organization default", "Server default"). */
  label: string;
  /** The inherited value as shown ("2 vCPU"); undefined when this page cannot read it. */
  value?: string;
  /** The page that sets it, when one does. */
  link?: InheritedLink;
  /** Who sets it, when no page does ("Set by the server administrator"). */
  note?: string;
}

/** Props of {@link InheritedField}. */
export interface InheritedFieldProps {
  /** Where the inherited value comes from. */
  source: InheritedSource;
  /** True when this scope sets its own value, false when it inherits. */
  overridden: boolean;
  /** Clears this scope's value. Absent: no reset action (read-only viewers). */
  onReset?: () => void;
  /** Disables the reset action (a save runs). */
  resetting?: boolean;
  /** Accessible name of the reset action, when several fields share a row. */
  resetLabel?: string;
  /** The field itself, above the line (optional: the line can sit under a row). */
  children?: ReactNode;
  /** Id of the line, for the field's `aria-describedby`. */
  id?: string;
  /** Extra classes on the wrapper. */
  className?: string;
}

/**
 * Tells whether a click asks the browser for a new tab or window, which a
 * link should then be left to do.
 *
 * @param event - The click.
 * @returns True with a modifier key or another button than the main one.
 */
function opensElsewhere(event: MouseEvent): boolean {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

/**
 * The text of the inherited value: "Organization default: 2 vCPU", or the
 * level alone when the value cannot be read here.
 *
 * @param source - Where the value comes from.
 * @returns The text.
 */
export function inheritedText(source: InheritedSource): string {
  return source.value === undefined ? source.label : `${source.label}: ${source.value}`;
}

/**
 * A field that inherits its value when left empty. Under the field, one line
 * says what applies: while inheriting, the inherited value and where it comes
 * from ("Organization default: 2 vCPU. Set in Settings › Organization ›
 * Policies"); once set here, what it overrides ("Overrides the organization
 * default of 2 vCPU.") and a "Reset to inherited" action. The link and the action are 40px tall on phones.
 *
 * @param props - Source, state, reset handler and the field.
 * @returns The field and its inheritance line.
 */
export function InheritedField({
  source,
  overridden,
  onReset,
  resetting = false,
  resetLabel,
  children,
  id,
  className,
}: InheritedFieldProps) {
  const { link, note } = source;
  return (
    <div className={cx('flex min-w-0 flex-col gap-1', className)}>
      {children}
      <p
        id={id}
        data-inherited={overridden ? 'overridden' : 'inherited'}
        className="m-0 flex flex-wrap items-center gap-x-2 text-secondary text-ink-3"
      >
        {overridden ? (
          <span>
            Overrides the {source.label.toLowerCase()}
            {source.value !== undefined && (
              <>
                {' of '}
                <span className="font-medium text-ink-2">{source.value}</span>
              </>
            )}
            .
          </span>
        ) : (
          <span>
            {source.label}
            {source.value !== undefined && (
              <>
                : <span className="font-medium text-ink-2">{source.value}</span>
              </>
            )}
            .
          </span>
        )}
        {link !== undefined ? (
          <a
            href={link.href}
            className="text-ink-2 underline underline-offset-2 mobile:inline-flex mobile:min-h-10 mobile:items-center"
            onClick={(event) => {
              if (link.onNavigate === undefined || opensElsewhere(event)) return;
              event.preventDefault();
              link.onNavigate(link.href);
            }}
          >
            Set in {link.label}
          </a>
        ) : (
          note !== undefined && <span>{note}.</span>
        )}
        {overridden && onReset !== undefined && (
          <Button
            size="xs"
            variant="secondary"
            disabled={resetting}
            aria-label={resetLabel}
            onClick={onReset}
            className="mobile:min-h-10"
          >
            Reset to inherited
          </Button>
        )}
      </p>
    </div>
  );
}
