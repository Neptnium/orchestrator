# Markdown renderer

One renderer of GitHub-flavoured Markdown for every surface: messages,
file previews, instructions, review comments and provider documents. What
it supports and refuses, for a reader: [docs/markdown.md](../../../../../../docs/markdown.md).

## Pipeline

```
text ─► renderMarkdownHtml (parser.ts)   markdown-it, raw HTML of the accepted elements passing through
     ─► sanitizeMarkdownHtml (sanitize.ts) DOMPurify: an inert tree, allow-listed elements and attributes
     ─► renderBlocks (render.tsx)          React elements from the walker's own table of elements
```

No step puts HTML text into the page: no `dangerouslySetInnerHTML`, and the
sanitised tree is read, never inserted or serialised again (the step
mutation XSS needs). The walker is a second allow-list: an element it does
not name gives its children only, and an attribute reaches the page only
when a `case` reads it.

| File                         | Role                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `Markdown.tsx`               | The component: `profile`, `layout`, `breaks`, `repository`, `rendered`           |
| `policy.ts`                  | The two profiles, the element and attribute lists, safe link and image addresses |
| `parser.ts`                  | markdown-it and its rules: alerts, task lists, maths, footnotes, emoji, anchors  |
| `sanitize.ts`                | DOMPurify's configuration; fails closed (plain text) where it cannot run         |
| `render.tsx`                 | The walker; type scale per layout; which code blocks become drawings             |
| `links.tsx`, `references.ts` | Links, file chips, colour dots; references of a provider document                |
| `images.tsx`                 | Where an image loads from, `<picture>` against the application's theme           |
| `CodeBlock.tsx`              | Code with its copy button                                                        |
| `RichBlock.tsx`              | A drawing with its source: lazy view, fallback, "Show source"                    |
| `Formula.tsx`, `math/`       | KaTeX (lazy chunk)                                                               |
| `mermaid/`                   | The page side of the diagram frame (`public/diagram-frame.html`, `.js`)          |
| `geo/`, `stl/`               | GeoJSON reader and map (Leaflet); ASCII STL reader and view (three.js)           |

## Rules to keep

- **`chat` never fetches.** No `img`, `picture`, `source`, media or frame fed
  by the text, no map (it asks for tiles), no CSS of the text's. The one
  frame is the diagram frame, which has no network. `security.test.tsx`
  checks it; add a payload there with any new element.
- **A marker gains nothing when forged.** The parser marks what it generates
  with classes (`MARKERS`); a text can write the same classes as raw HTML,
  and each one only selects a rendering its Markdown syntax selects too.
- **Text the page did not write goes through a reader of ours first**
  (`parseGeoJson`, `parseAsciiStl`): bounded, linear, returning numbers and
  plain strings. A library never gets the raw text, except KaTeX (run with
  `trust: false` and bounds) and Mermaid (in the frame).
- **A chip never reads an issue whole.** The state and title of referenced
  issues come from one batched lookup per document
  (`documents/issue-lookup.ts`, identity only on the server), for
  `MAX_EAGER_REFERENCES` distinct references on sight, shared by the texts
  of one document (`ReferenceBudget`); the others resolve when pointed at.
- **Heavy libraries are lazy chunks**: KaTeX, Leaflet, three.js, the emoji
  table; Mermaid is a script only the frame loads. Check the main chunk
  after adding a dependency.
- **The policy is real in the screenshots.** The harness serves the server's
  headers; a feature that needs a new source needs it in
  `packages/protocol/src/content-security-policy.ts`, with its test.

## Adding an element

1. `policy.ts`: add it to `SAFE_ELEMENTS` (or `DOCUMENT_ELEMENTS` if it
   loads something) and its attributes to `SAFE_ATTRIBUTES`.
2. `render.tsx`: add its `case`, reading each attribute it keeps.
3. Tests: its rendering in `fixture.test.tsx` or `parser.test.ts`, and a
   hostile use in `security.test.tsx`.
