import { describe, expect, it } from 'vitest';
import { areasServedFromStore } from './index.js';
import { sandboxesArea } from './sandboxes.js';

describe('the sandboxes area', () => {
  // Its readers read the store (`readSandboxSettings`): the environment is
  // imported one last time, then Settings › Sandboxes decides.
  it('is served from the store', () => {
    expect(sandboxesArea.servedFromStore).toBe(true);
    expect(areasServedFromStore().has('sandboxes')).toBe(true);
  });
});
