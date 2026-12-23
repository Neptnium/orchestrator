declare module 'markdown-it-emoji/lib/data/full.mjs' {
  /** GitHub's emoji codes: name without the colons, to the character. */
  const emoji: Readonly<Record<string, string>>;
  export default emoji;
}

declare module 'markdown-it-footnote' {
  import type MarkdownIt from 'markdown-it';

  /** The footnote plugin: `[^1]` references and their definitions. */
  const footnotes: (parser: MarkdownIt) => void;
  export default footnotes;
}
