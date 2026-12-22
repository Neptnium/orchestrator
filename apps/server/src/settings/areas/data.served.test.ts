import { describe, expect, it } from 'vitest';
import { areasServedFromStore } from './index.js';

describe('the data area', () => {
  // Settings › Data: its readers read the store (`data-lifecycle/installation-data.ts`),
  // so the import takes the environment's values one last time.
  it('is served from the store', () => {
    expect(areasServedFromStore().has('data')).toBe(true);
  });
});
