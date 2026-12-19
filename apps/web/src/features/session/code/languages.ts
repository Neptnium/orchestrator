import type { Refractor, Syntax } from 'refractor/core';

/**
 * Packaged grammars by refractor name, each loaded as its own chunk on first use.
 * A grammar that extends another (cpp extends c, php extends markup-templating)
 * registers its dependency itself.
 */
const grammars = {
  bash: () => import('refractor/bash'),
  batch: () => import('refractor/batch'),
  c: () => import('refractor/c'),
  clojure: () => import('refractor/clojure'),
  cmake: () => import('refractor/cmake'),
  cpp: () => import('refractor/cpp'),
  csharp: () => import('refractor/csharp'),
  css: () => import('refractor/css'),
  dart: () => import('refractor/dart'),
  diff: () => import('refractor/diff'),
  docker: () => import('refractor/docker'),
  elixir: () => import('refractor/elixir'),
  erlang: () => import('refractor/erlang'),
  fsharp: () => import('refractor/fsharp'),
  go: () => import('refractor/go'),
  graphql: () => import('refractor/graphql'),
  groovy: () => import('refractor/groovy'),
  haskell: () => import('refractor/haskell'),
  hcl: () => import('refractor/hcl'),
  ini: () => import('refractor/ini'),
  java: () => import('refractor/java'),
  javascript: () => import('refractor/javascript'),
  json: () => import('refractor/json'),
  json5: () => import('refractor/json5'),
  jsx: () => import('refractor/jsx'),
  julia: () => import('refractor/julia'),
  kotlin: () => import('refractor/kotlin'),
  latex: () => import('refractor/latex'),
  less: () => import('refractor/less'),
  lua: () => import('refractor/lua'),
  makefile: () => import('refractor/makefile'),
  markdown: () => import('refractor/markdown'),
  markup: () => import('refractor/markup'),
  nginx: () => import('refractor/nginx'),
  nix: () => import('refractor/nix'),
  objectivec: () => import('refractor/objectivec'),
  ocaml: () => import('refractor/ocaml'),
  perl: () => import('refractor/perl'),
  php: () => import('refractor/php'),
  powershell: () => import('refractor/powershell'),
  protobuf: () => import('refractor/protobuf'),
  python: () => import('refractor/python'),
  r: () => import('refractor/r'),
  ruby: () => import('refractor/ruby'),
  rust: () => import('refractor/rust'),
  sass: () => import('refractor/sass'),
  scala: () => import('refractor/scala'),
  scss: () => import('refractor/scss'),
  solidity: () => import('refractor/solidity'),
  sql: () => import('refractor/sql'),
  swift: () => import('refractor/swift'),
  toml: () => import('refractor/toml'),
  tsx: () => import('refractor/tsx'),
  typescript: () => import('refractor/typescript'),
  vim: () => import('refractor/vim'),
  yaml: () => import('refractor/yaml'),
  zig: () => import('refractor/zig'),
} satisfies Record<string, () => Promise<{ default: Syntax }>>;

/** Syntax grammars supported in the file preview, diffs, chat and tool output. */
export type CodeLanguage = keyof typeof grammars;

const aliases = new Map<string, CodeLanguage>([
  ['sh', 'bash'],
  ['shell', 'bash'],
  ['zsh', 'bash'],
  ['ksh', 'bash'],
  ['env', 'bash'],
  ['console', 'bash'],
  ['dockerfile', 'docker'],
  ['containerfile', 'docker'],
  ['golang', 'go'],
  ['js', 'javascript'],
  ['cjs', 'javascript'],
  ['mjs', 'javascript'],
  ['node', 'javascript'],
  ['jsonc', 'json5'],
  ['md', 'markdown'],
  ['mdx', 'markdown'],
  ['html', 'markup'],
  ['htm', 'markup'],
  ['xml', 'markup'],
  ['svg', 'markup'],
  ['xhtml', 'markup'],
  ['plist', 'markup'],
  ['csproj', 'markup'],
  ['py', 'python'],
  ['pyi', 'python'],
  ['python3', 'python'],
  ['rs', 'rust'],
  ['ts', 'typescript'],
  ['cts', 'typescript'],
  ['mts', 'typescript'],
  ['yml', 'yaml'],
  ['h', 'c'],
  ['c++', 'cpp'],
  ['cc', 'cpp'],
  ['cxx', 'cpp'],
  ['hpp', 'cpp'],
  ['hh', 'cpp'],
  ['hxx', 'cpp'],
  ['ino', 'cpp'],
  ['cs', 'csharp'],
  ['c#', 'csharp'],
  ['dotnet', 'csharp'],
  ['kt', 'kotlin'],
  ['kts', 'kotlin'],
  ['phtml', 'php'],
  ['rb', 'ruby'],
  ['gemspec', 'ruby'],
  ['rake', 'ruby'],
  ['ru', 'ruby'],
  ['sc', 'scala'],
  ['sbt', 'scala'],
  ['ex', 'elixir'],
  ['exs', 'elixir'],
  ['erl', 'erlang'],
  ['hrl', 'erlang'],
  ['hs', 'haskell'],
  ['pl', 'perl'],
  ['pm', 'perl'],
  ['ps1', 'powershell'],
  ['psm1', 'powershell'],
  ['psd1', 'powershell'],
  ['pwsh', 'powershell'],
  ['ps', 'powershell'],
  ['make', 'makefile'],
  ['mk', 'makefile'],
  ['mak', 'makefile'],
  ['gql', 'graphql'],
  ['graphqls', 'graphql'],
  ['proto', 'protobuf'],
  ['tf', 'hcl'],
  ['tfvars', 'hcl'],
  ['terraform', 'hcl'],
  ['m', 'objectivec'],
  ['mm', 'objectivec'],
  ['objc', 'objectivec'],
  ['objective-c', 'objectivec'],
  ['gradle', 'groovy'],
  ['clj', 'clojure'],
  ['cljs', 'clojure'],
  ['cljc', 'clojure'],
  ['edn', 'clojure'],
  ['ml', 'ocaml'],
  ['mli', 'ocaml'],
  ['fs', 'fsharp'],
  ['fsi', 'fsharp'],
  ['fsx', 'fsharp'],
  ['f#', 'fsharp'],
  ['jl', 'julia'],
  ['sol', 'solidity'],
  ['tex', 'latex'],
  ['vimrc', 'vim'],
  ['bat', 'batch'],
  ['cmd', 'batch'],
]);

/** Files recognised by their whole name, which have no telling extension. */
const fileNames = new Map<string, CodeLanguage>([
  ['Makefile', 'makefile'],
  ['makefile', 'makefile'],
  ['GNUmakefile', 'makefile'],
  ['CMakeLists.txt', 'cmake'],
  ['Gemfile', 'ruby'],
  ['Rakefile', 'ruby'],
  ['Podfile', 'ruby'],
  ['Vagrantfile', 'ruby'],
  ['Jenkinsfile', 'groovy'],
  ['nginx.conf', 'nginx'],
  ['.bashrc', 'bash'],
  ['.zshrc', 'bash'],
  ['.profile', 'bash'],
  ['.vimrc', 'vim'],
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
  const named = fileNames.get(name);
  if (named !== undefined) return named;
  if (/^(?:Dockerfile|Containerfile)(?:\.|$)/.test(name)) return 'docker';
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

/**
 * Every hint the registry recognises, for the table test that checks each one
 * reaches a grammar that tokenizes. Kept next to the maps so a new alias is
 * covered without editing the test.
 * @returns Fence names and extensions, and whole file names, with their grammar.
 */
export function languageHints(): {
  names: readonly (readonly [string, CodeLanguage])[];
  files: readonly (readonly [string, CodeLanguage])[];
} {
  const own = Object.keys(grammars).map((name) => [name, name as CodeLanguage] as const);
  return { names: [...own, ...aliases], files: [...fileNames] };
}
