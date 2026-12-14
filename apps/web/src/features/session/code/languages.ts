import type { Refractor, Syntax } from 'refractor/core';

const grammars = {
  bash: () => import('refractor/bash'),
  css: () => import('refractor/css'),
  diff: () => import('refractor/diff'),
  docker: () => import('refractor/docker'),
  go: () => import('refractor/go'),
  ini: () => import('refractor/ini'),
  javascript: () => import('refractor/javascript'),
  json: () => import('refractor/json'),
  json5: () => import('refractor/json5'),
  jsx: () => import('refractor/jsx'),
  markdown: () => import('refractor/markdown'),
  markup: () => import('refractor/markup'),
  python: () => import('refractor/python'),
  rust: () => import('refractor/rust'),
  sql: () => import('refractor/sql'),
  toml: () => import('refractor/toml'),
  tsx: () => import('refractor/tsx'),
  typescript: () => import('refractor/typescript'),
  yaml: () => import('refractor/yaml'),
} satisfies Record<string, () => Promise<{ default: Syntax }>>;

/** Syntax grammars supported in the file preview and chat. */
export type CodeLanguage = keyof typeof grammars;

const aliases = new Map<string, CodeLanguage>([
  ['sh', 'bash'],
  ['shell', 'bash'],
  ['zsh', 'bash'],
  ['env', 'bash'],
  ['dockerfile', 'docker'],
  ['js', 'javascript'],
  ['cjs', 'javascript'],
  ['mjs', 'javascript'],
  ['jsonc', 'json5'],
  ['md', 'markdown'],
  ['mdx', 'markdown'],
  ['html', 'markup'],
  ['xml', 'markup'],
  ['svg', 'markup'],
  ['py', 'python'],
  ['rs', 'rust'],
  ['ts', 'typescript'],
  ['cts', 'typescript'],
  ['mts', 'typescript'],
  ['yml', 'yaml'],
]);

/**
 * Resolves a fence's language name or a file extension to one of the packaged grammars.
 * @param name - Hint from a code fence or file name.
 * @returns The supported grammar, or null for plain text.
 */
export function codeLanguage(name: string | undefined): CodeLanguage | null {
  const hint = name?.trim().toLowerCase().split(/\s+/, 1)[0] ?? '';
  if (Object.hasOwn(grammars, hint)) return hint as CodeLanguage;
  return aliases.get(hint) ?? null;
}

/**
 * Selects a grammar from the basename, without guessing from potentially large contents.
 * @param name - Workspace file name.
 * @returns The supported grammar, or null for plain text.
 */
export function fileLanguage(name: string): CodeLanguage | null {
  if (name === 'Dockerfile' || name.startsWith('Dockerfile.')) return 'docker';
  if (/^\.env(?:\.|$)/.test(name)) return 'bash';
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? codeLanguage(name.slice(dot + 1)) : null;
}

const loads = new Map<CodeLanguage, Promise<Refractor>>();

/**
 * Loads and registers a grammar once. The engine is shared by all grammar chunks.
 * @param language - A packaged grammar.
 * @returns The tokenizing engine, ready for the requested language.
 */
export function loadGrammar(language: CodeLanguage): Promise<Refractor> {
  const existing = loads.get(language);
  if (existing !== undefined) return existing;
  const loading = Promise.all([import('refractor/core'), grammars[language]()]).then(
    ([{ refractor }, { default: syntax }]) => {
      refractor.register(syntax);
      return refractor;
    },
  );
  loads.set(language, loading);
  return loading;
}
