import { ReviewAnchorSchema } from '@app/protocol';
import { expect, it } from 'vitest';
import { diffLines, diffSelection, diffSides, locateReviewAnchor } from './diff-lines';

it('keeps old and new positions separate and avoids relocating to an ambiguous quote', () => {
  const projection = diffSides(
    diffLines(
      [
        '@@ -4,2 +4,3 @@',
        ' keep',
        '-old',
        '+new',
        '+new',
        '@@ -20,1 +21,1 @@',
        '-old',
        '+another',
      ].join('\n'),
    ),
  );
  const anchor = ReviewAnchorSchema.parse({
    repository: 'root',
    path: 'example.ts',
    comparison: { scope: 'branch' },
    identity: 'a'.repeat(64),
    side: 'old',
    start: 5,
    end: 5,
    quote: 'old',
  });
  expect(diffSelection(projection.new, 6, 5)).toEqual({
    start: 5,
    end: 6,
    quote: 'new\nnew',
    row: 4,
  });
  expect(diffSelection(projection.new, 6, 21)).toBeNull();
  expect(locateReviewAnchor(projection, anchor, anchor.identity)).toMatchObject({
    start: 5,
    end: 5,
    row: 2,
  });
  expect(locateReviewAnchor(projection, anchor, 'b'.repeat(64))).toBeNull();
  expect(locateReviewAnchor(projection, { ...anchor, side: 'new' }, 'b'.repeat(64))).toBeNull();
});
