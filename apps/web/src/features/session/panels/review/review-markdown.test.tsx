// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '../../../../../test/dom';
import { ReviewMarkdown } from './ReviewMarkdown';

afterEach(cleanup);

describe('ReviewMarkdown', () => {
  it('colours a fenced block with the shared grammar registry', async () => {
    const { container } = render(
      <ReviewMarkdown text={'Use a local:\n\n```lua\nlocal x = 1 -- one\n```'} />,
    );
    const code = container.querySelector('pre[aria-label="Code, lua"]');
    await vi.waitFor(() => {
      expect(code?.querySelector('.token.keyword')?.textContent).toBe('local');
    });
    expect(code?.textContent).toBe('local x = 1 -- one\n');
  });

  it('leaves a block without a known language as plain text', () => {
    const { container } = render(<ReviewMarkdown text={'```\nplain words\n```'} />);
    const code = container.querySelector('pre[aria-label="Code"]');
    expect(code?.textContent).toBe('plain words\n');
    expect(code?.querySelector('.token')).toBeNull();
  });
});
