import katex from 'katex';
import 'katex/dist/katex.min.css';
import { useLayoutEffect, useRef } from 'react';
import type { RichViewProps } from '../RichBlock';

/**
 * Draws a TeX formula into an element with KaTeX.
 *
 * @remarks
 * The formula is text from a message or a document, so KaTeX runs with
 * `trust: false` (no `\href`, `\url`, `\includegraphics`, `\htmlClass` and
 * their like: nothing it draws can link, load or carry an attribute of the
 * author's choice), a bound on macro expansion (`maxExpand`) and on the size
 * a formula may ask for (`maxSize`). KaTeX builds DOM nodes itself: no HTML
 * text is parsed.
 *
 * @param tex - The formula.
 * @param target - Element to fill; emptied first.
 * @param display - Display style (a centred block) instead of inline.
 * @throws ParseError when the formula is not valid TeX.
 */
export function renderFormula(tex: string, target: HTMLElement, display: boolean): void {
  katex.render(tex, target, {
    displayMode: display,
    throwOnError: true,
    trust: false,
    strict: 'ignore',
    maxExpand: 500,
    maxSize: 40,
    output: 'htmlAndMathml',
  });
  // Under a Content-Security-Policy without inline styles, a `style`
  // attribute set as an attribute is ignored; the same text set through the
  // style object is applied.
  for (const element of target.querySelectorAll<HTMLElement | SVGElement>('[style]')) {
    const text = element.getAttribute('style');
    if (text !== null) element.style.cssText = text;
  }
}

/**
 * A block formula, as the view of a `RichBlock`.
 *
 * @param props - The TeX source and the state callback.
 * @returns The centred formula.
 */
export default function FormulaView({ source, onState }: RichViewProps) {
  const target = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (target.current === null) return;
    try {
      renderFormula(source, target.current, true);
      onState('ready');
    } catch {
      target.current.textContent = '';
      onState('failed');
    }
  }, [source, onState]);
  return <div ref={target} className="max-w-full overflow-x-auto py-1 text-center text-ink" />;
}
