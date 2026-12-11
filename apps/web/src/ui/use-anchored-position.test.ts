import { describe, expect, it } from 'vitest';
import { computePosition } from './use-anchored-position';

/** A 100 × 30 anchor with its top left corner at (x, y). */
function anchor(x: number, y: number) {
  return { left: x, top: y, right: x + 100, bottom: y + 30, width: 100 };
}

const VIEWPORT = { width: 1000, height: 800 };
const BOX = { width: 200, height: 150 };

describe('computePosition', () => {
  it('places the box under the anchor, aligned as asked', () => {
    expect(computePosition(anchor(100, 100), BOX, VIEWPORT, 'bottom-start', 6)).toEqual({
      top: 136,
      left: 100,
      side: 'bottom',
    });
    expect(computePosition(anchor(500, 100), BOX, VIEWPORT, 'bottom-end', 6).left).toBe(400);
    expect(computePosition(anchor(500, 100), BOX, VIEWPORT, 'bottom', 6).left).toBe(450);
  });

  it('flips to the other side when the preferred one does not fit', () => {
    expect(computePosition(anchor(100, 700), BOX, VIEWPORT, 'bottom-start', 6)).toMatchObject({
      top: 544,
      side: 'top',
    });
    expect(computePosition(anchor(100, 20), BOX, VIEWPORT, 'top-start', 6)).toMatchObject({
      top: 56,
      side: 'bottom',
    });
  });

  it('keeps the preferred side when neither fits', () => {
    const tall = { width: 200, height: 790 };
    expect(computePosition(anchor(100, 400), tall, VIEWPORT, 'bottom-start', 6).side).toBe(
      'bottom',
    );
  });

  it('stays inside the viewport horizontally', () => {
    expect(computePosition(anchor(950, 100), BOX, VIEWPORT, 'bottom-start', 6).left).toBe(792);
    expect(computePosition(anchor(-50, 100), BOX, VIEWPORT, 'bottom-end', 6).left).toBe(8);
  });
});
