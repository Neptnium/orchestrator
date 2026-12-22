import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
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
  const [drawn, setDrawn] = useState(false);
  useLayoutEffect(() => {
    const element = target.current;
    if (element === null || typeof render !== 'function' || tex.length > MAX_FORMULA_LENGTH) {
      setDrawn(false);
      return;
    }
    try {
      render(tex, element, display);
      setDrawn(true);
    } catch {
      element.textContent = '';
      setDrawn(false);
    }
  }, [render, tex, display]);
  const fence = display ? '$$' : '$';
  return (
    <>
      <span
        ref={target}
        title={drawn ? tex : undefined}
        className={cx(!drawn && 'hidden', display && 'block overflow-x-auto py-1 text-center')}
      />
      {!drawn && <span data-formula-source="">{`${fence}${tex}${fence}`}</span>}
    </>
  );
}
