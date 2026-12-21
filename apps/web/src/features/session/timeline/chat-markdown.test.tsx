// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '../../../../test/app';
import { cleanup, click, render } from '../../../../test/dom';
import { workspaceKeys } from '../panels/files/queries';
import { AgentText } from './AgentText';
import { ChatFileLinks } from './file-links';
import { parseFileReference, parseWorkspaceFileLink } from './file-reference';
import { UserBubble } from './UserBubble';

afterEach(cleanup);

describe('chat Markdown', () => {
  it('renders headings, emphasis, links, lists, quotes, tables, and GFM tasks in a user message', () => {
    const { container } = render(
      <UserBubble
        text={[
          '# Heading',
          '',
          '**bold** and *italic* with `some code` and ~~deleted~~.',
          '',
          '> quoted words',
          '',
          '3. number',
          '',
          '- [x] first task',
          '- [ ] second task',
          '',
          '| Key | Value |',
          '| --- | ---: |',
          '| A | B |',
          '',
          '[Docs](https://example.com/docs), <me@example.com>, www.example.com',
        ].join('\n')}
      />,
    );

    expect(container.querySelector('h1')?.textContent).toBe('Heading');
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelector('em')?.textContent).toBe('italic');
    expect(container.querySelector('code')?.textContent).toBe('some code');
    expect(container.querySelector('del')?.textContent).toBe('deleted');
    expect(container.querySelector('blockquote')?.textContent).toBe('quoted words');
    expect(container.querySelector('ol')?.start).toBe(3);
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(
      Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'), (task) => [
        task.checked,
        task.disabled,
      ]),
    ).toEqual([
      [true, true],
      [false, true],
    ]);
    expect(container.querySelector('table th')?.textContent).toBe('Key');
    expect(container.querySelector('table td:last-child')?.textContent).toBe('B');
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://example.com/docs',
      'mailto:me@example.com',
      'http://www.example.com',
    ]);
    for (const link of links) {
      expect(link.target).toBe('_blank');
      expect(link.rel).toBe('noopener noreferrer');
    }
  });

  it('leaves bare file names as text and keeps real web links (QA3)', () => {
    const text =
      'Edit README.md, src/app.ts and docs/guide.md; see https://example.com/a, www.example.com or me@example.com.';
    for (const ui of [
      <UserBubble key="user" text={text} />,
      <AgentText key="agent" text={text} />,
    ]) {
      const { container } = render(ui);
      expect(
        Array.from(container.querySelectorAll('a'), (link) => link.getAttribute('href')),
      ).toEqual(['https://example.com/a', 'http://www.example.com', 'mailto:me@example.com']);
      expect(container.textContent).toContain('Edit README.md, src/app.ts and docs/guide.md;');
      cleanup();
    }
  });

  it('shows raw markup as text and drops javascript, data and relative link destinations', () => {
    const img = '<img src=x onerror=alert(1)>';
    const script = '<script>alert(1)</script>';
    const { container } = render(
      <AgentText
        text={[
          img,
          '',
          script,
          '',
          '[unsafe](javascript:alert%281%29) [encoded](java&#x73;cript:alert%281%29)',
          '',
          '[data](data:text/html,hi) [relative](/other) [safe](https://example.com)',
        ].join('\n')}
      />,
    );

    expect(container.textContent).toContain(img);
    expect(container.textContent).toContain(script);
    expect(container.querySelector('img, script')).toBeNull();
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.querySelector('a')?.href).toBe('https://example.com/');
  });

  it('keeps the same fence as text streams and renders syntax tokens when ready', async () => {
    const first = '# Intro\n\n```ts\nconst first = 1;';
    const { container, rerender } = render(<AgentText text={first} />);
    const heading = container.querySelector('h1');
    const fence = container.querySelector('pre');
    expect(fence?.textContent).toContain('const first = 1;');
    await waitFor(() => fence?.querySelector('.token.keyword'));

    rerender(<AgentText text={first + '\nconst second = 2;\n```'} />);
    expect(container.querySelector('h1')).toBe(heading);
    expect(container.querySelector('pre')).toBe(fence);
    expect(fence?.textContent).toContain('const second = 2;');
    expect(fence?.querySelectorAll('.token.keyword')).toHaveLength(2);
  });

  it('renders large fences as plain code', () => {
    const code = 'const value = 42;\n'.repeat(2500);
    const { container } = render(<AgentText text={'```ts\n' + code + '```'} />);
    expect(container.querySelector('pre code')?.textContent).toBe(code);
    expect(container.querySelector('.token')).toBeNull();
  });
});

describe('workspace file references', () => {
  it.each([
    ['lua/impl/background.lua', 'lua/impl/background.lua', undefined],
    ['lua/impl/background.lua:42', 'lua/impl/background.lua', 42],
    ['./lua/background.lua#L42', 'lua/background.lua', 42],
    ['docs/a%20b.md#L42-L50', 'docs/a b.md', 42],
    ['README.md:42', 'README.md', 42],
  ])('links %s using the Markdown display text', (href, path, line) => {
    const open = vi.fn();
    const { container } = render(
      <ChatFileLinks value={{ sessionId: 'session', open }}>
        <AgentText text={`[Read the implementation](${href})`} />
      </ChatFileLinks>,
    );
    const button = container.querySelector('button')!;
    expect(button.textContent).toBe('Read the implementation');
    expect(button.querySelector('svg')).not.toBeNull();
    click(button);
    expect(open).toHaveBeenCalledWith(path, line);
  });

  it.each([
    '../background.lua',
    'lua/%2e%2e/background.lua',
    '/etc/hosts',
    '//example.com/a.lua',
    'javascript:42',
    'file:///etc/hosts',
  ])('refuses %s as a workspace file link', (href) => {
    expect(parseWorkspaceFileLink(href)).toBeNull();
  });

  it('only makes a bare inline name clickable when exactly one loaded file matches', () => {
    const sessionId = 'session';
    const client = new QueryClient();
    const open = vi.fn();
    const entry = { name: 'background.lua', type: 'file', size: 12, git: 'clean' };
    const loaded = (path: string) => {
      act(() => {
        client.setQueryData(workspaceKeys.tree(sessionId, path), {
          path,
          entries: [entry],
          truncated: false,
        });
      });
    };
    const { container } = render(
      <QueryClientProvider client={client}>
        <ChatFileLinks value={{ sessionId, open }}>
          <AgentText text={'`background.lua:42`'} />
        </ChatFileLinks>
      </QueryClientProvider>,
    );
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('code')?.textContent).toBe('background.lua:42');
    loaded('lua/impl');
    click(container.querySelector('button')!);
    expect(open).toHaveBeenCalledWith('lua/impl/background.lua', 42);
    loaded('tests');
    expect(container.querySelector('button')).toBeNull();
  });

  it.each([
    ['deploy/compose/.env.example', 'deploy/compose/.env.example', undefined],
    ['apps/web/src/x.tsx:42', 'apps/web/src/x.tsx', 42],
    ['./scripts/e2e.sh:3', 'scripts/e2e.sh', 3],
    ['README.md', 'README.md', undefined],
    ['docs/notes.custom', 'docs/notes.custom', undefined],
    ['Dockerfile', 'Dockerfile', undefined],
    ['.env', '.env', undefined],
  ])('recognizes %s', (text, path, line) => {
    expect(parseFileReference(text)).toEqual(line === undefined ? { path } : { path, line });
  });

  it.each([
    'git status',
    'origin/main',
    '065ae1e',
    'event.payload',
    'example.com',
    'v1.2',
    'python3 tools/check.py',
    'a.b()',
    'file.',
    'my file.ts',
    '../other.ts',
    'apps/../other.ts',
    'apps/.git/config.json',
    '/etc/hosts',
    '~/project/file.ts',
    'https://example.com/a.ts',
    'a.ts:0',
    'a.ts:9007199254740992',
  ])('keeps %s as ordinary inline code', (text) => {
    expect(parseFileReference(text)).toBeNull();
  });
});
