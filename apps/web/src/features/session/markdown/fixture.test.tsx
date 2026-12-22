// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '../../../../test/app';
import { cleanup, click, render } from '../../../../test/dom';
import { markdownIssue } from '../../../../test/fixtures/v2/session/documents/data';
import { documentRepositoryOf } from '../documents/ProviderMarkdown';
import { Markdown } from './Markdown';
import { loadMarkdownEmoji } from './parser';

/*
 * The acceptance fixture: the body of the owner's test issue
 * (`github-flavoured-markdown.txt`), with what GitHub's rendering resolves in it,
 * drawn as a provider document. One test per section of the body.
 */
const rendered = markdownIssue.rendered;
const served = (source: string): string => {
  const image = rendered?.images.find((entry) => entry.source === source);
  if (image === undefined) throw new Error(`no served address for ${source}`);
  return image.url;
};

function draw(): HTMLElement {
  return render(
    <Markdown
      text={markdownIssue.body}
      profile="document"
      layout="document"
      repository={documentRepositoryOf(markdownIssue.url)}
      rendered={rendered}
    />,
  ).container;
}

/** The elements between a second-level heading and the next one. */
function section(container: HTMLElement, title: string): HTMLElement[] {
  const root = container.querySelector('[data-markdown]');
  const blocks = Array.from(root?.children ?? []) as HTMLElement[];
  const start = blocks.findIndex(
    (block) => block.tagName === 'H2' && block.textContent.trim() === title,
  );
  if (start === -1) throw new Error(`no section ${title}`);
  const next = blocks.findIndex((block, index) => index > start && block.tagName === 'H2');
  return blocks.slice(start + 1, next === -1 ? undefined : next);
}

const text = (blocks: HTMLElement[]): string => blocks.map((block) => block.textContent).join('\n');
const all = <T extends Element>(blocks: HTMLElement[], selector: string): T[] =>
  blocks.flatMap((block) => [
    ...(block.matches(selector) ? [block as unknown as T] : []),
    ...block.querySelectorAll<T>(selector),
  ]);

beforeAll(async () => {
  await loadMarkdownEmoji();
});

const scrollIntoView = vi.fn();

beforeEach(() => {
  scrollIntoView.mockClear();
  // The test DOM has no layout: jumping to an anchor is observed here.
  Element.prototype.scrollIntoView = scrollIntoView;
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-theme');
});

describe('GitHub-flavoured Markdown: the acceptance fixture', () => {
  it('titles: six levels, both notations, a rule under the first two and a muted sixth', () => {
    const container = draw();
    for (const [tag, title] of [
      ['h1', 'Titre H1'],
      ['h2', 'Titre H2'],
      ['h3', 'Titre H3'],
      ['h4', 'Titre H4'],
      ['h5', 'Titre H5'],
      ['h6', 'Titre H6'],
    ] as const) {
      expect(container.querySelector(tag)?.textContent).toBe(title);
    }
    expect(container.querySelectorAll('h1')[1]?.textContent).toBe('Titre alternatif H1');
    expect(
      Array.from(container.querySelectorAll('h2'), (heading) => heading.textContent),
    ).toContain('Titre alternatif H2');
    for (const tag of ['h1', 'h2']) {
      expect(container.querySelector(tag)?.className).toContain('border-b');
    }
    expect(container.querySelector('h3')?.className).not.toContain('border-b');
    expect(container.querySelector('h6')?.className).toContain('text-ink-3');
  });

  it('text: inline HTML is drawn, not written, and the comment is gone', () => {
    const blocks = section(draw(), 'Texte');
    const [first] = blocks;
    expect(first?.querySelector('strong')?.textContent).toBe('Gras');
    expect(first?.querySelector('em')?.textContent).toBe('italique');
    expect(first?.querySelector('del')?.textContent).toBe('barré');
    expect(first?.querySelector('ins')?.textContent).toBe('souligné');
    expect(first?.querySelector('sub')?.textContent).toBe('2');
    expect(first?.querySelector('sup')?.textContent).toBe('2');
    expect(Array.from(first?.querySelectorAll('kbd') ?? [], (key) => key.textContent)).toEqual([
      'Ctrl',
      'C',
    ]);
    expect(first?.querySelector('mark')?.textContent).toBe('surligné');
    const written = text(blocks);
    expect(written).not.toMatch(/<\/?(ins|sub|sup|kbd|mark)>/);
    expect(written).toContain('*pas en italique*, # pas un titre');
    expect(written).toContain('é è ç œ ß 日本語 العربية');
    expect(written).not.toContain('Ce commentaire ne doit pas');
    expect(written).not.toContain('<!--');
    // The backslash at the end of a line breaks it.
    expect(
      blocks.find((block) => block.textContent.includes('retour forcé'))?.querySelector('br'),
    ).not.toBeNull();
  });

  it('text: emoji codes are characters and a colour in code gets its dot', () => {
    const blocks = section(draw(), 'Texte');
    expect(text(blocks)).toContain('Emojis : 🚀 🎉 🐛 🔥');
    expect(text(blocks)).not.toMatch(/:(rocket|tada|bug):/);
    const dots = all<HTMLElement>(blocks, '[data-color-dot]');
    expect(dots.map((dot) => dot.parentElement?.textContent)).toEqual([
      '#0969DA',
      'rgb(9, 105, 218)',
      'hsl(212, 92%, 45%)',
    ]);
    // The same blue three ways (the test DOM writes them all as rgb).
    expect(dots.map((dot) => dot.style.backgroundColor)).toEqual([
      'rgb(9, 105, 218)',
      'rgb(9, 105, 218)',
      'rgb(9, 108, 220)',
    ]);
  });

  it('links: plain, titled, by reference, automatic, and to a section of the document', () => {
    const container = draw();
    const blocks = section(container, 'Liens et références');
    const links = all<HTMLAnchorElement>(blocks, 'a');
    const byText = (label: string) => links.find((link) => link.textContent === label);
    expect(byText('Lien simple')?.getAttribute('href')).toBe('https://github.com');
    expect(byText('Lien avec titre')?.title).toBe('Titre au survol');
    expect(byText('Lien par référence')?.getAttribute('href')).toBe('https://docs.github.com');
    expect(byText('https://github.com')?.getAttribute('href')).toBe('https://github.com');
    for (const link of [byText('Lien simple'), byText('Lien par référence')]) {
      expect(link?.target).toBe('_blank');
      expect(link?.rel).toBe('noopener noreferrer');
    }

    const anchor = byText('Lien vers une section');
    const target = Array.from(container.querySelectorAll('h2')).find(
      (heading) => heading.textContent === 'Tableaux',
    );
    expect(target?.id).toMatch(/user-content-tableaux$/);
    expect(anchor?.getAttribute('href')).toBe(`#${target?.id ?? ''}`);
    expect(anchor?.target).toBe('');
    if (anchor !== undefined) click(anchor);
    // Jumps inside the document, without touching the page's address.
    expect(scrollIntoView.mock.contexts).toEqual([target]);
    expect(document.activeElement).toBe(target);
    expect(window.location.hash).toBe('');
  });

  it('references: an issue and a pull request of another repository link to the page GitHub resolved; code never links', () => {
    const blocks = section(draw(), 'Liens et références');
    const hrefs = all<HTMLAnchorElement>(blocks, 'a').map((link) => link.getAttribute('href'));
    expect(hrefs).toContain('https://git.example.com/you/cctf-2/issues/1');
    expect(hrefs).toContain('https://git.example.com/octocat/Hello-World/pull/1');
    const mention = all<HTMLElement>(blocks, 'code').find(
      (code) => code.textContent === '@username',
    );
    expect(mention).toBeDefined();
    expect(mention?.closest('a')).toBeNull();
  });

  it('lists: three levels, numbered with sub-items, and tasks with their state', () => {
    const blocks = section(draw(), 'Listes');
    const [bullets, numbered, tasks] = blocks;
    expect(bullets?.tagName).toBe('UL');
    expect(bullets?.querySelector(':scope ul ul li')?.textContent.trim()).toBe('Niveau 3');
    expect(numbered?.tagName).toBe('OL');
    expect(numbered?.querySelectorAll(':scope > li')).toHaveLength(3);
    expect(numbered?.querySelectorAll(':scope ol li')).toHaveLength(2);
    const boxes = Array.from(tasks?.querySelectorAll<HTMLInputElement>('input') ?? []);
    expect(boxes.map((box) => [box.type, box.checked, box.disabled, box.ariaLabel])).toEqual([
      ['checkbox', true, true, 'Completed task'],
      ['checkbox', false, true, 'Incomplete task'],
      ['checkbox', true, true, 'Completed task'],
      ['checkbox', false, true, 'Incomplete task'],
    ]);
    expect(text(blocks)).not.toMatch(/\[[ x]\]/);
  });

  it('quotes: nested, with a list inside', () => {
    const [quote] = section(draw(), 'Citations');
    expect(quote?.tagName).toBe('BLOCKQUOTE');
    expect(quote?.querySelector('blockquote')?.textContent).toBe('Citation imbriquée');
    expect(quote?.querySelectorAll('ul li')).toHaveLength(2);
    expect(quote?.querySelector('li strong')?.textContent).toBe('gras');
  });

  it('alerts: the five kinds, named and without their marker', () => {
    const blocks = section(draw(), 'Alertes');
    const alerts = all<HTMLElement>(blocks, '[role="note"]');
    expect(alerts.map((alert) => alert.getAttribute('aria-label'))).toEqual([
      'Note',
      'Tip',
      'Important',
      'Warning',
      'Caution',
    ]);
    expect(alerts.map((alert) => alert.querySelector('p')?.textContent)).toEqual([
      'Note',
      'Tip',
      'Important',
      'Warning',
      'Caution',
    ]);
    expect(alerts.map((alert) => alert.querySelectorAll('p')[1]?.textContent)).toEqual([
      'Information utile.',
      'Petit conseil.',
      'Information importante.',
      'Attention à ça.',
      'Action risquée.',
    ]);
    // One colour per kind, an icon each, and no plain quote left.
    expect(new Set(alerts.map((alert) => alert.className)).size).toBe(5);
    expect(alerts.every((alert) => alert.querySelector('svg') !== null)).toBe(true);
    expect(all(blocks, 'blockquote')).toHaveLength(0);
    expect(text(blocks)).not.toContain('[!');
  });

  it('code: seven blocks with their language, each with a button that copies it', async () => {
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const blocks = section(draw(), 'Code');
    const code = all<HTMLElement>(blocks, 'pre');
    expect(code.map((pre) => pre.getAttribute('aria-label'))).toEqual([
      'Code, javascript',
      'Code, python',
      'Code, diff',
      'Code, json',
      'Code',
      'Code',
      'Code, markdown',
    ]);
    expect(code[4]?.textContent).toContain('lorem ipsum dolor sit amet');
    expect(code[5]?.textContent).toBe('Bloc de code par indentation\n');
    // A fence inside a longer fence is code, not a block of its own.
    expect(code[6]?.textContent).toBe('```js\n// Bloc de code dans un bloc de code\n```\n');
    await waitFor(() => code[0]?.querySelector('.token.keyword'));

    const copies = all<HTMLButtonElement>(blocks, 'button[aria-label="Copy code"]');
    expect(copies).toHaveLength(7);
    const [python] = copies.slice(1);
    if (python !== undefined) click(python);
    await waitFor(() => writeText.mock.calls.length === 1);
    expect(writeText).toHaveBeenCalledWith(
      'def fibo(n: int) -> int:\n    return n if n < 2 else fibo(n - 1) + fibo(n - 2)\n',
    );
    await waitFor(() => blocks.some((block) => block.textContent.includes('Copied')));
  });

  it('tables: aligned columns, and an HTML table with merged cells', () => {
    const blocks = section(draw(), 'Tableaux');
    const [markdown, html] = all<HTMLTableElement>(blocks, 'table');
    expect(
      Array.from(markdown?.querySelectorAll('th') ?? [], (cell) => [
        cell.textContent,
        cell.style.textAlign,
      ]),
    ).toEqual([
      ['Gauche', 'left'],
      ['Centre', 'center'],
      ['Droite', 'right'],
    ]);
    const cells = Array.from(markdown?.querySelectorAll('td') ?? []);
    expect(cells[1]?.querySelector('strong')?.textContent).toBe('Gras');
    expect(cells[3]?.querySelector('code')?.textContent).toBe('code');
    expect(cells[4]?.querySelector('a')?.getAttribute('href')).toBe('https://github.com');
    expect(cells[6]?.textContent).toBe('Pipe | échappé');
    expect(cells[7]?.textContent).toBe('✅');
    expect(cells[8]?.querySelector('del')?.textContent).toBe('50 €');

    expect(html?.querySelector('th')?.colSpan).toBe(2);
    expect(html?.querySelector('th')?.textContent).toBe('Tableau HTML fusionné');
    expect(html?.querySelector('td')?.rowSpan).toBe(2);
    expect(Array.from(html?.querySelectorAll('td') ?? [], (cell) => cell.textContent)).toEqual([
      'Deux lignes',
      'A',
      'B',
    ]);
    expect(text(blocks)).not.toContain('<table>');
  });

  it("images: loaded from GitHub's image proxy only, sized and aligned as written, never telling where from", () => {
    const blocks = section(draw(), 'Images');
    const images = all<HTMLImageElement>(blocks, 'img');
    expect(images.map((image) => image.getAttribute('src'))).toEqual([
      served('https://placehold.co/600x200/png'),
      served('https://img.shields.io/badge/status-test-brightgreen'),
      served('https://placehold.co/200x100/png'),
      served('https://placehold.co/400x100/222/fff/png?text=Dark'),
      served('https://example.com/introuvable.png'),
    ]);
    for (const image of images) {
      expect(image.getAttribute('referrerpolicy')).toBe('no-referrer');
      expect(image.getAttribute('loading')).toBe('lazy');
    }
    expect(images.map((image) => image.alt)).toEqual([
      'Image simple',
      'Image cliquable',
      'Image centrée',
      'Image selon le thème',
      'Image cassée',
    ]);
    // A linked image stays a link.
    expect(images[1]?.closest('a')?.getAttribute('href')).toBe('https://github.com');
    expect(images[0]?.closest('a')).toBeNull();
    // `width="200"` inside `<p align="center">`.
    expect(images[2]?.width).toBe(200);
    expect(images[2]?.closest('p')?.style.textAlign).toBe('center');
    // Nothing but `<img>` reaches the page.
    expect(all(blocks, 'picture, source')).toHaveLength(0);
    expect(text(blocks)).not.toContain('<picture>');
  });

  it("images: a themed picture follows the application's theme, not the system's", async () => {
    const blocks = section(draw(), 'Images');
    const themed = (): string | null | undefined =>
      all<HTMLImageElement>(blocks, 'img')
        .find((image) => image.alt === 'Image selon le thème')
        ?.getAttribute('src');
    expect(themed()).toBe(served('https://placehold.co/400x100/222/fff/png?text=Dark'));
    act(() => {
      document.documentElement.setAttribute('data-theme', 'light');
    });
    await waitFor(() => themed() === served('https://placehold.co/400x100/eee/000/png?text=Light'));
  });

  it('images: a broken one falls back to its alternative text, as a link to what was written', () => {
    const blocks = section(draw(), 'Images');
    const broken = all<HTMLImageElement>(blocks, 'img').find(
      (image) => image.alt === 'Image cassée',
    );
    act(() => {
      broken?.dispatchEvent(new Event('error'));
    });
    const fallback = all<HTMLAnchorElement>(blocks, 'a').find(
      (link) => link.textContent === 'Image cassée',
    );
    expect(fallback?.getAttribute('href')).toBe('https://example.com/introuvable.png');
    expect(all<HTMLImageElement>(blocks, 'img').map((image) => image.alt)).not.toContain(
      'Image cassée',
    );
  });

  it('foldable sections: closed, nested, open by default, with Markdown inside', () => {
    const blocks = section(draw(), 'Sections repliables');
    const [closed, open] = blocks as HTMLDetailsElement[];
    expect(closed?.tagName).toBe('DETAILS');
    expect(closed?.open).toBe(false);
    expect(closed?.querySelector('summary')?.textContent).toBe('Clique pour ouvrir');
    expect(closed?.querySelector('strong')?.textContent).toBe('markdown');
    expect(closed?.querySelector('pre')?.getAttribute('aria-label')).toBe('Code, bash');
    const nested = closed?.querySelector('details');
    expect(nested?.querySelector('summary')?.textContent).toBe('Section imbriquée');
    expect(nested?.textContent).toContain('Encore plus caché.');
    expect(open?.open).toBe(true);
    expect(open?.querySelector('summary')?.textContent).toBe('Ouverte par défaut');
    expect(open?.textContent).toContain('Déjà visible.');
    expect(text(blocks)).not.toMatch(/<\/?(details|summary)/);
  });

  it('maths: inline, block and fenced formulas are drawn, their source kept behind a toggle', async () => {
    const blocks = section(draw(), 'Maths');
    // Until the formula library is loaded, the source is on screen.
    expect(text(blocks)).toContain('E = mc^2');
    await waitFor(() => all(blocks, '.katex').length === 3);
    const [inline, integral, matrix] = all<HTMLElement>(blocks, '.katex');
    expect(inline?.closest('p')?.textContent).toContain('Inline : ');
    expect(inline?.querySelector('annotation')?.textContent).toBe('E = mc^2');
    expect(integral?.querySelector('annotation')?.textContent).toContain(
      '\\int_{-\\infty}^{\\infty}',
    );
    expect(matrix?.querySelector('annotation')?.textContent).toContain('\\begin{pmatrix}');
    expect(all(blocks, '.katex-display')).toHaveLength(2);
    expect(all(blocks, 'pre')).toHaveLength(0);

    const toggles = all<HTMLButtonElement>(blocks, 'button').filter(
      (button) => button.textContent === 'Show source',
    );
    expect(toggles).toHaveLength(2);
    const [last] = toggles.slice(-1);
    if (last !== undefined) click(last);
    expect(all<HTMLElement>(blocks, 'pre').map((pre) => pre.textContent)).toEqual([
      '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
    ]);
    expect(last?.textContent).toBe('Show formula');
    expect(last?.ariaPressed).toBe('true');
  });

  it('diagrams: each one goes to its own sandboxed frame, its source readable until it is drawn', async () => {
    const blocks = section(draw(), 'Mermaid');
    // Nothing is drawn in the test DOM: the three sources stay on screen.
    expect(all<HTMLElement>(blocks, 'pre').map((pre) => pre.textContent.split('\n')[0])).toEqual([
      'flowchart LR',
      'sequenceDiagram',
      'pie title Répartition',
    ]);
    const frames = await waitFor(() => {
      const found = all<HTMLIFrameElement>(blocks, 'iframe');
      return found.length === 3 ? found : null;
    });
    for (const frame of frames) {
      expect(frame.getAttribute('src')).toBe('/diagram-frame.html');
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      // No room, and nothing of the diagram in the page itself.
      expect(frame.style.height).toBe('0px');
    }
    expect(all(blocks, 'svg:not([data-icon])')).toHaveLength(0);
    expect(all(blocks, '[data-rich="loading"]')).toHaveLength(3);
  });

  it('map: the geometry is drawn by the application, over tiles from the one named provider', async () => {
    const blocks = section(draw(), 'Carte GeoJSON');
    await waitFor(() => all(blocks, '[data-rich="ready"]').length === 1);
    const [map] = all<HTMLElement>(blocks, '.leaflet-container');
    expect(map?.getAttribute('aria-label')).toBe('Map of the GeoJSON geometry');
    // The point of the fixture, as a vector of the page: no image, no request.
    expect(map?.querySelectorAll('path.leaflet-interactive')).toHaveLength(1);
    expect(map?.querySelector('.leaflet-control-attribution')?.textContent).toContain(
      'OpenStreetMap',
    );
    for (const tile of map?.querySelectorAll<HTMLImageElement>('img.leaflet-tile') ?? []) {
      expect(new URL(tile.src).origin).toBe('https://tile.openstreetmap.org');
    }
    expect(all(blocks, 'pre')).toHaveLength(0);
    const toggle = all<HTMLButtonElement>(blocks, 'button').find(
      (button) => button.textContent === 'Show source',
    );
    if (toggle !== undefined) click(toggle);
    expect(all<HTMLElement>(blocks, 'pre')[0]?.textContent).toContain(
      '"type": "FeatureCollection"',
    );
  });

  it('3D model: without WebGL the source stays, with a word on why', async () => {
    // The test DOM has no WebGL, like a device where it is turned off.
    const blocks = section(draw(), 'Modèle 3D STL');
    await waitFor(() => all(blocks, '[data-rich="failed"]').length === 1);
    const [source] = all<HTMLElement>(blocks, 'pre');
    expect(source?.textContent).toContain('solid pyramide');
    expect(source?.textContent).toContain('endsolid pyramide');
    expect(text(blocks)).toContain('The 3D model could not be drawn: its source is shown.');
    expect(all(blocks, 'canvas')).toHaveLength(0);
  });

  it('footnotes: numbered references and a list that links back', () => {
    const container = draw();
    const references = all<HTMLAnchorElement>(section(container, 'Notes de bas de page'), 'sup a');
    expect(references.map((link) => link.textContent)).toEqual(['1', '2']);
    const notes = container.querySelector('section[aria-label="Footnotes"]');
    const items = Array.from(notes?.querySelectorAll('li') ?? []);
    expect(items.map((item) => item.textContent.replace(/\s*↩\uFE0E?\s*$/u, ''))).toEqual([
      'Première note.',
      'Note nommée, avec du gras.',
    ]);
    expect(items[1]?.querySelector('strong')?.textContent).toBe('gras');
    expect(references[0]?.getAttribute('href')).toBe(`#${items[0]?.id ?? ''}`);
    const back = items[0]?.querySelector<HTMLAnchorElement>(
      'a[aria-label="Back to the reference"]',
    );
    expect(back?.getAttribute('href')).toBe(`#${references[0]?.parentElement?.id ?? 'none'}`);
    expect(container.textContent).not.toContain('[^1]');
    expect(container.textContent).not.toContain('[^note]');
  });

  it('separators and the last line', () => {
    const blocks = section(draw(), 'Séparateurs');
    expect(all(blocks, 'hr')).toHaveLength(2);
    expect(text(blocks)).toContain('Fin du test 🏁');
  });

  it('every id of the document is behind the content prefix, and unique on a page of two', () => {
    const { container } = render(
      <>
        <Markdown text={markdownIssue.body} profile="document" />
        <Markdown text={markdownIssue.body} profile="document" />
      </>,
    );
    const ids = Array.from(container.querySelectorAll('[id]'), (element) => element.id);
    expect(ids.length).toBeGreaterThan(40);
    expect(ids.every((id) => id.includes('user-content-'))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
