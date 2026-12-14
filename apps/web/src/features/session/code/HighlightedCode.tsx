import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Refractor } from 'refractor/core';
import { loadGrammar, type CodeLanguage } from './languages';

type SyntaxNodes = ReturnType<Refractor['highlight']>['children'];

/** Use plain text for large previews and unusually long lines, such as minified files. */
const MAX_HIGHLIGHT_LENGTH = 32_000;
const LONG_LINE = /^[^\r\n]{2001}/m;

function tokenSpans(nodes: SyntaxNodes): ReactNode {
  return nodes.map((node, index) => {
    if (node.type === 'text') return node.value;
    if (node.type !== 'element') return null;
    const classes = node.properties.className;
    return (
      <span key={index} className={Array.isArray(classes) ? classes.join(' ') : undefined}>
        {tokenSpans(node.children)}
      </span>
    );
  });
}

/**
 * Shows code immediately and adds token colors when its grammar is ready.
 * React renders every token as text or a span, including code that resembles HTML.
 * @param props - Code and its optional grammar.
 * @returns The code with syntax highlighting when available.
 */
export function HighlightedCode({
  text,
  language,
}: {
  text: string;
  language: CodeLanguage | null;
}) {
  const eligible =
    language !== null &&
    text.length > 0 &&
    text.length <= MAX_HIGHLIGHT_LENGTH &&
    !LONG_LINE.test(text)
      ? language
      : null;
  const [loaded, setLoaded] = useState<{ language: CodeLanguage; tokenizer: Refractor }>();
  useEffect(() => {
    if (eligible === null) return;
    let active = true;
    void loadGrammar(eligible).then(
      (tokenizer) => {
        if (active) setLoaded({ language: eligible, tokenizer });
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [eligible]);

  const tokens = useMemo(() => {
    if (loaded === undefined || loaded.language !== eligible) return text;
    try {
      return tokenSpans(loaded.tokenizer.highlight(text, loaded.language).children);
    } catch {
      return text;
    }
  }, [loaded, eligible, text]);

  return <code className="syntax-code">{tokens}</code>;
}
