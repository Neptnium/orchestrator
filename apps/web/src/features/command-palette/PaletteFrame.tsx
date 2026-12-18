/*
 * The surface of the palette and of the shortcuts dialog: a frosted panel
 * near the top of the window over the blurred veil, without a title row (the
 * search field leads), and a full-width sheet on phones.
 *
 * Adapted from agent-orchestrator's `CommandDialog` (frontend/src/renderer/
 * components/ui/command.tsx), Apache License 2.0,
 * https://github.com/OrchestratorInc/agent-orchestrator: its placement, its
 * "no open animation" rule for keyboard tools and its footer. Built on this
 * app's own primitives and tokens.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { cx } from '../../ui/cx';
import { focusFirst, trapTab } from '../../ui/focus';
import { ModalSurface } from '../../ui/ModalSurface';
import { LAYER_ATTRIBUTE, Portal } from '../../ui/Portal';
import { useDismiss } from '../../ui/use-dismiss';
import { useFocusReturn } from '../../ui/use-focus-return';
import { chordKeyCaps, isMacPlatform } from './shortcuts';

/** Props of {@link PaletteFrame}. */
export interface PaletteFrameProps {
  /** Accessible name of the dialog. */
  label: string;
  /** Called on Escape and on a click on the veil. */
  onClose: () => void;
  /** Search field, list and footer. */
  children: ReactNode;
}

/**
 * Frame of a keyboard-driven overlay. It is mounted only while open: focus
 * goes to the first field on mount and back to where it was on unmount, Tab
 * stays inside, and the page behind does not scroll.
 *
 * @param props - Name, close handler and content.
 * @returns The overlay.
 */
export function PaletteFrame({ label, onClose, children }: PaletteFrameProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDismiss({ open: true, onDismiss: onClose, floatingRef: dialogRef, outsidePress: false });
  useFocusReturn(true, dialogRef);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    focusFirst(dialog);
    // Focus that lands on the page behind comes back in.
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target;
      if (!(target instanceof Element) || dialog.contains(target)) return;
      const layer = target.closest(`[${LAYER_ATTRIBUTE}]`);
      if (layer !== null && !layer.contains(dialog)) return;
      focusFirst(dialog);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      trapTab(event, dialog);
    };
    document.addEventListener('focusin', onFocusIn);
    dialog.addEventListener('keydown', onKeyDown);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      dialog.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = overflow;
    };
  }, []);

  return (
    <Portal>
      <div className="fixed inset-0 z-50">
        <div aria-hidden="true" className="veil absolute inset-0 bg-veil" onClick={onClose} />
        <ModalSurface
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={label}
          data-command-palette=""
          tabIndex={-1}
          className={cx(
            'absolute top-[12vh] left-1/2 flex max-h-[min(560px,76dvh)] w-[min(640px,calc(100%-32px))] -translate-x-1/2 flex-col overflow-hidden outline-none',
            // A full-width sheet on phones: flush with the top and the sides.
            'mobile:top-0 mobile:max-h-[85dvh] mobile:w-full mobile:rounded-t-none',
          )}
        >
          {children}
        </ModalSurface>
      </div>
    </Portal>
  );
}

/** Props of {@link KeyCaps}. */
export interface KeyCapsProps {
  /** Key labels, one cap each. */
  keys: readonly string[];
}

/**
 * Small key caps, as the footer hints of the palette draw them.
 *
 * @param props - The keys.
 * @returns The caps.
 */
export function KeyCaps({ keys }: KeyCapsProps) {
  return (
    <span className="inline-flex items-center gap-1" aria-hidden="true">
      {keys.map((key, index) => (
        <kbd
          key={`${key}-${index}`}
          className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-chip border border-line-strong bg-field px-1 font-[inherit] text-[11px] leading-none text-ink-2"
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}

/** Props of {@link FooterHint}. */
export interface FooterHintProps {
  /** Key labels. */
  keys: readonly string[];
  /** What the keys do. */
  label: string;
}

/**
 * One hint of the footer: key caps and what they do.
 *
 * @param props - Keys and label.
 * @returns The hint.
 */
export function FooterHint({ keys, label }: FooterHintProps) {
  return (
    <span className="inline-flex flex-none items-center gap-1.5">
      <KeyCaps keys={keys} />
      <span>{label}</span>
    </span>
  );
}

/** Props of {@link PaletteFooter}. */
export interface PaletteFooterProps {
  /** Hints, left to right. */
  children: ReactNode;
}

/**
 * The strip under the list with the keyboard hints. Hidden on phones, which
 * have no keyboard to hint at.
 *
 * @param props - The hints.
 * @returns The footer.
 */
export function PaletteFooter({ children }: PaletteFooterProps) {
  return (
    <div
      aria-hidden="true"
      className="flex h-10 flex-none items-center gap-3.5 border-t border-line bg-hover px-4 text-meta text-ink-3 mobile:hidden"
    >
      {children}
    </div>
  );
}

/**
 * The text of a chord for a row: `⌘K` on macOS, `Ctrl+K` elsewhere.
 *
 * @param chord - The chord.
 * @param mac - Whether `Mod` is the Command key; the platform's by default.
 * @returns The text.
 */
export function chordText(chord: string, mac = isMacPlatform()): string {
  const caps = chordKeyCaps(chord, mac);
  return caps.join(mac ? '' : '+');
}
