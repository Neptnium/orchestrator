// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '../../../test/dom';
import { tabbableElements } from '../../ui/focus';
import { NotificationsContent } from './notifications';

afterEach(cleanup);

describe('NotificationsContent', () => {
  it('lets keyboard users reach and scroll the list (Safari does not make it a tab stop itself)', () => {
    const { container } = render(<NotificationsContent />);
    const list = container.querySelector('ul')!;
    expect(tabbableElements(container)).toContain(list);
    expect(list.getAttribute('aria-label')).toBe('Notification list');
  });

  it('keeps room for a row, so a panel too short for header and list scrolls as a whole', () => {
    const { container } = render(<NotificationsContent />);
    const list = container.querySelector('ul')!;
    // The list shrinks (min-h-0 would let it reach 0 px) but not below one row.
    expect(list.classList.contains('min-h-0')).toBe(false);
    expect(list.classList.contains('min-h-24')).toBe(true);
  });

  it('lets the wheel chain from the list to the panel (the popover contains it, not the list)', () => {
    const { container } = render(<NotificationsContent />);
    expect(container.querySelector('ul')!.classList.contains('overscroll-contain')).toBe(false);
  });
});
