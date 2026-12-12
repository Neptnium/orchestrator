import { describe, expect, it } from 'vitest';
import { parseAgentText, parseInline } from './agent-text';

describe('parseInline', () => {
  it('turns backtick spans into code runs and keeps the rest as text', () => {
    expect(parseInline('Le correctif est sur `065ae1e` : flag `2` ok')).toEqual([
      { kind: 'text', text: 'Le correctif est sur ' },
      { kind: 'code', text: '065ae1e' },
      { kind: 'text', text: ' : flag ' },
      { kind: 'code', text: '2' },
      { kind: 'text', text: ' ok' },
    ]);
  });

  it('leaves a lone or empty backtick pair as text', () => {
    expect(parseInline('a ` b')).toEqual([{ kind: 'text', text: 'a ` b' }]);
    expect(parseInline('a `` b')).toEqual([{ kind: 'text', text: 'a `` b' }]);
  });
});

describe('parseAgentText', () => {
  it('splits paragraphs on blank lines and keeps line breaks inside one', () => {
    expect(parseAgentText('Ligne 1\nLigne 2\n\n\nSuite')).toEqual([
      { kind: 'paragraph', parts: [{ kind: 'text', text: 'Ligne 1\nLigne 2' }] },
      { kind: 'paragraph', parts: [{ kind: 'text', text: 'Suite' }] },
    ]);
  });

  it('extracts fenced code blocks with their language', () => {
    expect(
      parseAgentText('Voici :\n```toml\n[challenge.limits]\nsubmissions = 3\n```\nFin.'),
    ).toEqual([
      { kind: 'paragraph', parts: [{ kind: 'text', text: 'Voici :' }] },
      { kind: 'code', language: 'toml', text: '[challenge.limits]\nsubmissions = 3' },
      { kind: 'paragraph', parts: [{ kind: 'text', text: 'Fin.' }] },
    ]);
  });

  it('runs a fence that is still streaming to the end', () => {
    expect(parseAgentText('```\nls -la')).toEqual([
      { kind: 'code', language: null, text: 'ls -la' },
    ]);
  });

  it('returns nothing for blank text', () => {
    expect(parseAgentText('  \n\n ')).toEqual([]);
  });
});
