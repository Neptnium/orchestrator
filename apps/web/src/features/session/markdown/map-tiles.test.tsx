// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tileImage } from './geo/tiles';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('map tile image', () => {
  it("tells the tile host the application's origin and nothing more, before the image is asked for", () => {
    // What the element says at the moment its address is set: that is when the request leaves.
    const asked: (string | null)[] = [];
    vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (
      this: HTMLImageElement,
    ) {
      asked.push(this.getAttribute('referrerpolicy'));
    });
    const tile = tileImage('https://tile.openstreetmap.org/13/4149/2817.png', () => undefined);
    // OpenStreetMap's tile policy asks a browser for a referrer; the
    // application's own pages send none across origins (`same-origin`).
    expect(asked).toEqual(['strict-origin']);
    expect(tile.getAttribute('referrerpolicy')).toBe('strict-origin');
    expect(tile.alt).toBe('');
  });

  it('reports a tile that loads, one that does not, and an empty one outside the world', () => {
    const done = vi.fn();
    const tile = tileImage('https://tile.openstreetmap.org/1/0/0.png', done);
    tile.dispatchEvent(new Event('load'));
    expect(done).toHaveBeenLastCalledWith(tile, true);
    const missing = tileImage('https://tile.openstreetmap.org/1/1/0.png', done);
    missing.dispatchEvent(new Event('error'));
    expect(done).toHaveBeenLastCalledWith(missing, false);
    expect(missing.style.visibility).toBe('hidden');
    const outside = tileImage(null, done);
    expect(done).toHaveBeenLastCalledWith(outside, true);
    expect(outside.hasAttribute('src')).toBe(false);
  });
});
