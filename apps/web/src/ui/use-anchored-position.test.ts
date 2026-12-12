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
    expect(computePosition(anchor(100, 100), BOX, VIEWPORT, 'bottom-start', 6)).toMatchObject({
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

  it('caps the height to the space on the side used', () => {
    expect(computePosition(anchor(100, 100), BOX, VIEWPORT, 'bottom-start', 6).maxHeight).toBe(656);
    expect(computePosition(anchor(100, 700), BOX, VIEWPORT, 'bottom-start', 6).maxHeight).toBe(686);
  });

  it('uses the roomier side, capped and scrollable, when neither fits', () => {
    // A 240px-tall window, anchor at 130–160: 66px of room below, 116px above.
    const short = { width: 320, height: 240 };
    const tall = { width: 300, height: 300 };
    expect(computePosition(anchor(10, 130), tall, short, 'bottom-start', 6)).toEqual({
      top: 8,
      left: 10,
      side: 'top',
      maxHeight: 116,
    });
    expect(computePosition(anchor(10, 60), tall, short, 'top-start', 6)).toMatchObject({
      top: 96,
      side: 'bottom',
      maxHeight: 136,
    });
  });

  it('keeps the preferred side when both have the same room', () => {
    const tall = { width: 200, height: 790 };
    const middle = { left: 100, right: 200, width: 100, top: 385, bottom: 415 };
    expect(computePosition(middle, tall, VIEWPORT, 'bottom-start', 6).side).toBe('bottom');
  });

  it('stays inside the viewport horizontally', () => {
    expect(computePosition(anchor(950, 100), BOX, VIEWPORT, 'bottom-start', 6).left).toBe(792);
    expect(computePosition(anchor(-50, 100), BOX, VIEWPORT, 'bottom-end', 6).left).toBe(8);
  });

  it('places a right-start box beside the anchor, tops aligned, flipping to the left', () => {
    expect(computePosition(anchor(100, 100), BOX, VIEWPORT, 'right-start', 8)).toEqual({
      top: 100,
      left: 208,
      side: 'right',
      maxHeight: 784,
    });
    // No room on the right: on the left of the anchor.
    expect(computePosition(anchor(750, 100), BOX, VIEWPORT, 'right-start', 8)).toMatchObject({
      left: 542,
      side: 'left',
    });
    // Near the bottom: moved up to stay inside the viewport.
    expect(computePosition(anchor(100, 760), BOX, VIEWPORT, 'right-start', 8).top).toBe(642);
  });
});
