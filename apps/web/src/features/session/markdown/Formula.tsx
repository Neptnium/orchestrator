import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { cx } from '../../../ui/cx';

/** Longest formula drawn; a longer one stays its TeX source. */
export const MAX_FORMULA_LENGTH = 4000;

type Renderer = (tex: string, target: HTMLElement, display: boolean) => void;

let renderer: Renderer | 'failed' | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Loads KaTeX (its code, style sheet and fonts) the first time a formula is
 * on screen: it is a lazy chunk, never in the main bundle.
 *
 * @returns The renderer once loaded, `failed` when the chunk could not be
 *   loaded, null before.
 */
function useFormulaRenderer(): Renderer | 'failed' | null {
  const current = useSyncExternalStore(subscribe, () => renderer);
  useEffect(() => {
    loading ??= import('./math/katex')
      .then(
        (module) => {
          renderer = module.renderFormula;
        },
        () => {
          renderer = 'failed';
        },
      )
      .then(() => {
        for (const listener of listeners) listener();
      });
  }, []);
  return current;
}

/** Props of {@link Formula}. */
export interface FormulaProps {
  /** TeX source. */
  tex: string;
  /** Display style: `$$...$$` written inside a paragraph. */
  display: boolean;
}

/**
 * An inline formula. Until KaTeX is loaded, when the formula is not valid
 * TeX, or when it is longer than {@link MAX_FORMULA_LENGTH}, its source is
 * shown between dollar signs, as written.
 *
 * @param props - Source and style.
 * @returns The formula.
 */
export function Formula({ tex, display }: FormulaProps) {
  const render = useFormulaRenderer();
  const target = useRef<HTMLSpanElement>(null);
  const source = useRef<HTMLSpanElement>(null);
  // The library writes into `target`; which of the two spans shows is set
  // on the elements themselves, in the same pass, before the browser paints.
  useLayoutEffect(() => {
    const drawing = target.current;
    const written = source.current;
    if (drawing === null || written === null) return;
    let drawn = false;
    if (typeof render === 'function' && tex.length <= MAX_FORMULA_LENGTH) {
      try {
        render(tex, drawing, display);
        drawn = true;
      } catch {
        // Not valid TeX, or over a bound: the source stays.
      }
    }
    if (!drawn) drawing.textContent = '';
    drawing.hidden = !drawn;
    written.hidden = drawn;
    drawing.title = drawn ? tex : '';
  }, [render, tex, display]);
  const fence = display ? '$$' : '$';
  return (
    <>
      <span
        ref={target}
        hidden
        // `hidden` wins over `block` (the base styles make it so).
        className={cx(display && 'block overflow-x-auto py-1 text-center')}
      />
      <span ref={source} data-formula-source="">{`${fence}${tex}${fence}`}</span>
    </>
  );
}
