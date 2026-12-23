import { MAX_RENDERED_MARKDOWN_ENTRIES } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { renderedMarkdownOf } from './github-rendered-markdown.js';

const ORIGIN = 'https://github.com';

/*
 * What GitHub's renderer answered (POST /markdown, mode gfm, context
 * octocat/Hello-World, 2026-12-22) for a body with an image, a centred
 * image, a themed picture, references, a mention and commits. Attributes
 * that play no part here (hovercards) are cut.
 */
const PROXIED =
  'https://camo.githubusercontent.com/8f4a44411db4ed377f6b709a6ad849f6e836dad1fc1e5f1a1acea6255fd6226e/68747470733a2f2f706c616365686f6c642e636f2f363030783230302f706e67';
const DARK =
  'https://camo.githubusercontent.com/c679b29dbd4e3dbe6b4fde10f2c47254dae5093b2d3309a1a2e29841c4ed5e9e/68747470733a2f2f706c616365686f6c642e636f2f343030783130302f3232322f6666662f706e673f746578743d4461726b';
const LIGHT =
  'https://camo.githubusercontent.com/2e7d9c76552a40eed0a353e8c490a009d93f6b33afa1b15f80330bfd56f8ca6a/68747470733a2f2f706c616365686f6c642e636f2f343030783130302f6565652f3030302f706e673f746578743d4c69676874';
const QUERY =
  'https://camo.githubusercontent.com/0bf2d35bd4af50cd4ebd817dfe35b9cac770f71a25f84e16f82cf406d27237c8/68747470733a2f2f6578616d706c652e636f6d2f612e706e673f783d3126793d32';
const COMMIT =
  'https://github.com/octocat/Hello-World/commit/7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';

const RENDERED = [
  `<p dir="auto"><a target="_blank" rel="noopener noreferrer nofollow" href="${PROXIED}"><img src="${PROXIED}" alt="Simple" data-canonical-src="https://placehold.co/600x200/png" style="max-width: 100%;"></a></p>`,
  '<themed-picture data-catalyst-inline="true"><picture>',
  `  <source media="(prefers-color-scheme: dark)" srcset="${DARK}" data-canonical-src="https://placehold.co/400x100/222/fff/png?text=Dark">`,
  `  <img src="${LIGHT}" alt="Themed" data-canonical-src="https://placehold.co/400x100/eee/000/png?text=Light">`,
  '</picture></themed-picture>',
  `<p dir="auto"><a target="_blank" rel="noopener noreferrer nofollow" href="${QUERY}"><img src="${QUERY}" alt="q" data-canonical-src="https://example.com/a.png?x=1&amp;y=2" style="max-width: 100%;"></a></p>`,
  '<p dir="auto">See <a class="issue-link js-issue-link" data-url="https://github.com/octocat/Hello-World/issues/1" data-hovercard-type="pull_request" href="https://github.com/octocat/Hello-World/pull/1">#1</a>, #99999999, ',
  '<a class="issue-link js-issue-link" data-hovercard-type="issue" href="https://github.com/octocat/Spoon-Knife/issues/1">octocat/Spoon-Knife#1</a>, ',
  '<a class="user-mention notranslate" data-hovercard-type="user" href="https://github.com/octocat">@octocat</a>, commit ',
  `<a class="commit-link" data-hovercard-type="commit" href="${COMMIT}"><tt>7fd1a60</tt></a> and `,
  '<code class="notranslate">#1</code> in code, <a href="https://example.com/">a plain link</a>.</p>',
  '<p dir="auto"><a target="_blank" rel="noopener noreferrer" href="https://github.com/user-attachments/assets/0f8c2f1e-0d6c-4f0c-9d5a-1b2c3d4e5f60"><img src="https://github.com/user-attachments/assets/0f8c2f1e-0d6c-4f0c-9d5a-1b2c3d4e5f60" alt="upload" style="max-width: 100%;"></a></p>',
].join('\n');

describe('renderedMarkdownOf', () => {
  it("reads each image's proxied address against the address written, entities decoded", () => {
    const rendered = renderedMarkdownOf(RENDERED, '', ORIGIN);
    expect(rendered?.images).toEqual([
      { source: 'https://placehold.co/600x200/png', url: PROXIED },
      { source: 'https://placehold.co/400x100/222/fff/png?text=Dark', url: DARK },
      { source: 'https://placehold.co/400x100/eee/000/png?text=Light', url: LIGHT },
      { source: 'https://example.com/a.png?x=1&y=2', url: QUERY },
    ]);
  });

  it('reads the references GitHub linked, with the page it resolved, and nothing else', () => {
    const rendered = renderedMarkdownOf(RENDERED, '', ORIGIN);
    expect(rendered?.links).toEqual([
      // Number 1 is a pull request there: an issue-shaped reference opens it.
      { text: '#1', url: 'https://github.com/octocat/Hello-World/pull/1' },
      { text: 'octocat/Spoon-Knife#1', url: 'https://github.com/octocat/Spoon-Knife/issues/1' },
      { text: '@octocat', url: 'https://github.com/octocat' },
      { text: '7fd1a60', url: COMMIT },
    ]);
  });

  it('matches the signed address of a private upload to the address written, by its identifier', () => {
    // The shape GitHub documents for a private repository; no real answer of
    // one is recorded here.
    const written =
      'https://github.com/user-attachments/assets/0f8c2f1e-0d6c-4f0c-9d5a-1b2c3d4e5f60';
    const signed =
      'https://private-user-images.githubusercontent.com/583231/412345678-0f8c2f1e-0d6c-4f0c-9d5a-1b2c3d4e5f60.png?jwt=header.payload.signature';
    const legacy =
      'https://github.com/octocat/private/assets/583231/9a8b7c6d-1111-2222-3333-444455556666';
    const legacySigned =
      'https://private-user-images.githubusercontent.com/583231/300000000-9a8b7c6d-1111-2222-3333-444455556666.png?jwt=a.b.c';
    const rendered = renderedMarkdownOf(
      `<p><a href="${signed}"><img src="${signed}" alt="shot"></a> <img src="${legacySigned}" alt="old"></p>`,
      `![shot](${written})\n\n![old](${legacy})`,
      ORIGIN,
    );
    expect(rendered?.images).toEqual([
      { source: written, url: signed },
      { source: legacy, url: legacySigned },
    ]);
  });

  it('keeps no image served from another host and no reference on another origin', () => {
    const rendered = renderedMarkdownOf(
      [
        '<img src="https://evil.example/pixel.png" data-canonical-src="https://placehold.co/1x1/png">',
        '<img src="http://camo.githubusercontent.com/a/b" data-canonical-src="https://placehold.co/2x2/png">',
        '<img src="https://camo.githubusercontent.com.evil.example/a/b" data-canonical-src="https://placehold.co/3x3/png">',
        '<img src="https://user:secret@camo.githubusercontent.com/a/b" data-canonical-src="https://placehold.co/4x4/png">',
        '<a class="issue-link" href="https://evil.example/octocat/Hello-World/issues/1">#1</a>',
        '<a class="issue-link" href="javascript:alert(1)">#2</a>',
      ].join('\n'),
      '',
      ORIGIN,
    );
    expect(rendered).toEqual({ images: [], links: [] });
  });

  it('says nothing without a rendering, and an empty answer when GitHub resolved nothing', () => {
    expect(renderedMarkdownOf(undefined, 'See #1', ORIGIN)).toBeUndefined();
    expect(renderedMarkdownOf(null, 'See #1', ORIGIN)).toBeUndefined();
    expect(renderedMarkdownOf('<p dir="auto">See #1</p>', 'See #1', ORIGIN)).toEqual({
      images: [],
      links: [],
    });
  });

  it('bounds what it keeps and the time it takes on a hostile rendering', () => {
    const many = Array.from(
      { length: MAX_RENDERED_MARKDOWN_ENTRIES + 50 },
      (_, index) =>
        `<a class="issue-link" href="https://github.com/o/r/issues/${String(index + 1)}">#${String(index + 1)}</a>`,
    ).join(' ');
    expect(renderedMarkdownOf(many, '', ORIGIN)?.links).toHaveLength(MAX_RENDERED_MARKDOWN_ENTRIES);
    // Unclosed links: each one is scanned to the end at worst.
    const started = performance.now();
    renderedMarkdownOf('<a class="issue-link" href="x">'.repeat(20_000), '', ORIGIN);
    expect(performance.now() - started).toBeLessThan(2000);
    // Past the size a document's body can render to, nothing is read.
    expect(renderedMarkdownOf('x'.repeat(2_000_001), '', ORIGIN)).toBeUndefined();
  });
});
