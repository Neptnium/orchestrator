/*
 * Design guard: the mechanical rules of docs/design/v2/DESIGN-LANGUAGE.md,
 * checked against the source (adapted from agent-orchestrator's
 * `design-system-guard.test.ts`, Apache-2.0; see NOTICE).
 *
 * App-wide: no ALL CAPS class, no gradient background, no hover or press
 * motion. In the shared primitives (src/ui): no raw palette colour and no
 * pixel literal for a radius or a type size.
 *
 * KNOWN_DEBT lists files that broke a rule before it existed. A file there may
 * be fixed (then remove it); never add one.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

/** Files that broke a rule before the guard existed, by rule. */
const KNOWN_DEBT: Record<string, readonly string[]> = {
  // The gallery's frost demo paints a backdrop to blur.
  gradient: ['dev/ui-gallery/foundations.tsx'],
  // Owned by other work: the thinking line, the wordmark and the agent badges.
  pixelLiteral: ['ui/ThinkingIndicator.tsx', 'ui/Wordmark.tsx', 'ui/AgentBadge.tsx'],
};

/**
 * Every source file under a directory.
 *
 * @param dir - Absolute directory.
 * @returns Absolute paths of the .ts, .tsx and .css files, tests excluded.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** One source file: its path from src/ and its text. */
interface Source {
  file: string;
  text: string;
}

const SOURCES: Source[] = sourceFiles(SRC).map((path) => ({
  file: relative(SRC, path),
  text: readFileSync(path, 'utf8'),
}));

/** A token that looks like a utility class (`mobile:h-10`, `text-ink`, `p-[3px]`). */
const UTILITY = /^!?[a-z0-9@[\]&>*_:./%()#,=-]+$/;

/**
 * String literals of a source that read as class lists: most of their words
 * are utilities, so prose that happens to say "uppercase" is not one.
 *
 * @param text - Source text.
 * @returns The class tokens of each class-list literal.
 */
function classLists(text: string): string[][] {
  const lists: string[][] = [];
  for (const match of text.matchAll(/(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g)) {
    const tokens = (match[2] ?? '').split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const utilities = tokens.filter((token) => UTILITY.test(token) && /[-:]/.test(token));
    if (utilities.length * 2 >= tokens.length) lists.push(tokens);
  }
  return lists;
}

/**
 * Files that break a rule, minus the known debt for it.
 *
 * @param rule - Key in {@link KNOWN_DEBT}.
 * @param sources - Files to check.
 * @param breaks - Returns the offending snippets of one file.
 * @returns `file: snippet` lines.
 */
function violations(
  rule: string,
  sources: Source[],
  breaks: (source: Source) => string[],
): string[] {
  const debt = KNOWN_DEBT[rule] ?? [];
  return sources
    .filter((source) => !debt.includes(source.file))
    .flatMap((source) => breaks(source).map((snippet) => `${source.file}: ${snippet}`));
}

const PRIMITIVES = SOURCES.filter((source) => source.file.startsWith('ui/'));

describe('design guard', () => {
  it('writes no ALL CAPS: sentence case in the copy instead', () => {
    expect(
      violations('uppercase', SOURCES, ({ file, text }) =>
        file.endsWith('.css')
          ? (text.match(/text-transform:\s*uppercase/g) ?? [])
          : classLists(text)
              .flat()
              .filter((token) => token === 'uppercase' || token.endsWith(':uppercase')),
      ),
    ).toEqual([]);
  });

  it('paints no gradient: surfaces and hairlines instead (a fade is a mask)', () => {
    expect(
      violations('gradient', SOURCES, ({ file, text }) => {
        if (file.endsWith('.css')) {
          // The working-text sweep (`.shimmer`) clips a gradient to the text.
          return (text.match(/background(-image)?:\s*[^;]*gradient\(/g) ?? []).filter(
            () => file !== 'ui/theme.css',
          );
        }
        return classLists(text)
          .flat()
          .filter((token) =>
            /(^|:)bg-(linear|radial|conic|gradient)|^bg-\[.*gradient\(/.test(token),
          );
      }),
    ).toEqual([]);
  });

  it('never moves a control on hover or press: the surface shows it', () => {
    expect(
      violations('motion', SOURCES, ({ text }) =>
        classLists(text)
          .flat()
          .filter((token) =>
            /(^|:)(hover|active|focus|focus-visible|group-hover):-?(scale|translate|rotate)-/.test(
              token,
            ),
          ),
      ),
    ).toEqual([]);
  });

  it('colours primitives with tokens only, never the raw palette', () => {
    const palette =
      /^(.*:)?(text|bg|border|fill|stroke|outline|ring|shadow|divide|from|to|via)-(white|black|(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})(\/\d+)?$/;
    expect(
      violations('palette', PRIMITIVES, ({ text }) =>
        classLists(text)
          .flat()
          .filter((token) => palette.test(token)),
      ),
    ).toEqual([]);
  });

  it('sizes primitives from the scales, never a pixel literal for type or radius', () => {
    expect(
      violations('pixelLiteral', PRIMITIVES, ({ text }) =>
        classLists(text)
          .flat()
          .filter((token) => /(^|:)(text|rounded(-[a-z]{1,2})?)-\[\d+(\.\d+)?px\]/.test(token)),
      ),
    ).toEqual([]);
  });

  it('keeps the known debt real: every listed file exists', () => {
    const files = new Set(SOURCES.map((source) => source.file));
    for (const listed of Object.values(KNOWN_DEBT).flat()) expect(files).toContain(listed);
  });

  it('recognises class lists and leaves prose alone', () => {
    expect(classLists(`cx('mt-2 uppercase tracking-wide', x)`)).toEqual([
      ['mt-2', 'uppercase', 'tracking-wide'],
    ]);
    expect(classLists(`'Enter the uppercase suffix of the variable.'`)).toEqual([]);
  });
});
