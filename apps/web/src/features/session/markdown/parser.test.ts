import { describe, expect, it } from 'vitest';
import { codeSpanColor } from './colors';
import { loadMarkdownEmoji, MARKERS, renderMarkdownHtml } from './parser';
import { createSlugger, headingSlug } from './slug';

const chat = (text: string): string => renderMarkdownHtml(text, 'chat');
const doc = (text: string): string => renderMarkdownHtml(text, 'document');

describe('Markdown parser: raw HTML', () => {
  it('lets the accepted elements through and writes any other tag as text', () => {
    const html = chat('H<sub>2</sub>O, <kbd>Ctrl</kbd>, Array<string>, <script>alert(1)</script>');
    expect(html).toContain('H<sub>2</sub>O');
    expect(html).toContain('<kbd>Ctrl</kbd>');
    expect(html).toContain('Array&lt;string>');
    expect(html).toContain('&lt;script>alert(1)&lt;/script>');
  });

  it('accepts an image element in a document only', () => {
    const image = '<p align="center">\n  <img src="https://placehold.co/1x1" alt="x">\n</p>';
    expect(doc(image)).toContain('<img src="https://placehold.co/1x1" alt="x">');
    expect(chat(image)).toContain('&lt;img src="https://placehold.co/1x1" alt="x">');
    expect(chat(image)).toContain('<p align="center">');
  });

  it('keeps a Markdown image as a link in chat, and as text inside a link', () => {
    expect(chat('![Alt](https://example.com/a.png)')).toContain(
      '<a href="https://example.com/a.png">Alt</a>',
    );
    expect(chat('![](https://example.com/a.png)')).toContain('>Image</a>');
    const linked = chat('[![Badge](https://example.com/b.svg)](https://example.com)');
    expect(linked).toContain('<a href="https://example.com">Badge</a>');
    expect(doc('![Alt](https://example.com/a.png)')).toContain(
      '<img src="https://example.com/a.png" alt="Alt">',
    );
  });

  it('keeps a comment as a comment, for the sanitiser to drop', () => {
    expect(chat('<!-- hidden --><script>')).toContain('<!-- hidden -->&lt;script>');
  });
});

describe('Markdown parser: GitHub extensions', () => {
  it('marks the five alerts, at the top level only, and removes their marker', () => {
    for (const kind of ['note', 'tip', 'important', 'warning', 'caution']) {
      const html = chat(`> [!${kind.toUpperCase()}]\n> Text.`);
      expect(html).toContain(`<blockquote class="${MARKERS.alert} ${MARKERS.alert}-${kind}">`);
      expect(html).not.toContain('[!');
    }
    expect(chat('> [!NOTE]\n>\n> Later paragraph.')).toContain('<p>Later paragraph.</p>');
    expect(chat('> > [!NOTE]\n> > Nested.')).not.toContain(MARKERS.alert);
    expect(chat('> [!UNKNOWN]\n> Text.')).not.toContain(MARKERS.alert);
  });

  it('reads maths between dollars and leaves prices and shell variables alone', () => {
    expect(chat('Inline: $E = mc^2$.')).toContain(`<span class="${MARKERS.math}">E = mc^2</span>`);
    expect(chat('$$x^2$$ inline')).toContain(
      `<span class="${MARKERS.math} ${MARKERS.mathDisplay}">x^2</span>`,
    );
    expect(chat('$`a_b`$')).toContain(`<span class="${MARKERS.math}">a_b</span>`);
    expect(chat('$$\n\\int_0^1 x\n$$')).toContain(
      `<div class="${MARKERS.mathBlock}">\\int_0^1 x</div>`,
    );
    for (const prose of [
      'It costs $5 and $10.',
      'Between $5-$10 a month',
      'export PATH=$HOME/bin:$PATH',
      'a $ alone and another $ later',
      'cash$ and $',
    ]) {
      expect(chat(prose)).not.toContain(MARKERS.math);
    }
    expect(chat('`$x$` in code')).not.toContain(MARKERS.math);
    expect(chat('An escaped \\$x\\$ stays')).not.toContain(MARKERS.math);
  });

  it('escapes what a formula holds', () => {
    expect(chat('$a < b$')).toContain(`<span class="${MARKERS.math}">a &lt; b</span>`);
    expect(chat('$$\n</div><script>alert(1)</script>\n$$')).toContain('&lt;script&gt;');
  });

  it('leaves an unclosed block of maths as text while it streams', () => {
    const html = chat('$$\n\\int_0^1 x');
    expect(html).not.toContain(MARKERS.mathBlock);
    expect(html).toContain('\\int_0^1 x');
  });

  it('numbers footnotes and collects their texts at the end', () => {
    const html = chat('One[^1] and two[^name].\n\n[^1]: First.\n[^name]: Second, **bold**.');
    expect(html).toContain(
      `<sup class="${MARKERS.footnoteRef}"><a href="#fn1" id="fnref1">1</a></sup>`,
    );
    expect(html).toContain('<a href="#fn2" id="fnref2">2</a>');
    expect(html).toContain(`<section class="${MARKERS.footnotes}"><ol>`);
    expect(html).toContain('<li id="fn2" class="footnote-item">');
    expect(html).toContain(`class="${MARKERS.footnoteBackref}"`);
    // Not GitHub's: an inline footnote stays text.
    expect(chat('Text^[inline note].')).not.toContain(MARKERS.footnoteRef);
  });

  it('marks task list items', () => {
    const html = chat('- [x] done\n- [ ] todo\n- plain');
    expect(html).toContain(`<li class="${MARKERS.taskItem}">`);
    expect(html).toContain(`<span class="${MARKERS.task} ${MARKERS.task}-checked"></span>`);
    expect(html).toContain(`${MARKERS.task}-unchecked`);
    expect(html.match(new RegExp(MARKERS.taskItem, 'g'))).toHaveLength(2);
  });

  it("gives headings GitHub's anchors, numbering the repeated ones", () => {
    const html = chat('## Liens et références\n\n## Tableaux\n\n## Tableaux\n\n### `code` & more!');
    expect(html).toContain('<h2 id="liens-et-références">');
    expect(html).toContain('<h2 id="tableaux">');
    expect(html).toContain('<h2 id="tableaux-1">');
    expect(html).toContain('<h3 id="code--more">');
  });

  it('writes column alignment as an attribute: a style would not pass the sanitiser', () => {
    const html = chat('| a | b | c |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |');
    expect(html).toContain('<th align="left">');
    expect(html).toContain('<td align="center">');
    expect(html).toContain('<td align="right">');
    expect(html).not.toContain('style=');
  });

  it('keeps line breaks in a message and joins them in a file', () => {
    expect(chat('one\ntwo')).toContain('one<br>\ntwo');
    expect(renderMarkdownHtml('one\ntwo', 'chat', false)).toContain('one\ntwo');
    expect(renderMarkdownHtml('one\\\ntwo', 'chat', false)).toContain('<br>');
  });

  it('turns emoji codes into characters once the table is loaded, outside words, code and links', async () => {
    await loadMarkdownEmoji();
    expect(chat(':rocket: :tada: :bug: :white_check_mark: :checkered_flag: :+1:')).toContain(
      '🚀 🎉 🐛 ✅ 🏁 👍',
    );
    expect(chat('ratio a:b:c and 12:30:45')).toContain('ratio a:b:c and 12:30:45');
    expect(chat(':not_an_emoji_name:')).toContain(':not_an_emoji_name:');
    expect(chat('`:rocket:`')).toContain(':rocket:');
    expect(chat('https://example.com/:rocket:/x')).toContain(':rocket:');
  });
});

describe('heading anchors and colours', () => {
  it('slugs as GitHub does', () => {
    expect(headingSlug('Titre alternatif H1')).toBe('titre-alternatif-h1');
    expect(headingSlug('  Modèle 3D STL ')).toBe('modèle-3d-stl');
    expect(headingSlug('日本語 & العربية!')).toBe('日本語--العربية');
    expect(headingSlug('!!!')).toBe('');
    const slug = createSlugger();
    expect([slug('A'), slug('A'), slug('A'), slug('a-1')]).toEqual(['a', 'a-1', 'a-2', 'a-1-1']);
  });

  it("recognises GitHub's three colour notations and nothing around them", () => {
    expect(codeSpanColor('#0969DA')).toBe('#0969da');
    expect(codeSpanColor('rgb(9, 105, 218)')).toBe('rgb(9 105 218)');
    expect(codeSpanColor('hsl(212, 92%, 45%)')).toBe('hsl(212 92% 45%)');
    for (const text of [
      '#fff',
      '#0969DA ',
      ' #0969DA',
      'rgb(256, 0, 0)',
      'hsl(361, 0%, 0%)',
      'rgb(1, 2, 3); background: url(https://example.com/x)',
      'url(https://example.com/x)',
      'red',
    ]) {
      expect(codeSpanColor(text)).toBeNull();
    }
  });
});
