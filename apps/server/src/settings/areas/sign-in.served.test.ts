import { describe, expect, it } from 'vitest';
import { areasServedFromStore } from './index.js';
import { signInArea } from './sign-in.js';

describe('the sign-in area', () => {
  // Settings, Sign-in: each login reads its lifetime from the store.
  it('is served from the store', () => {
    expect(signInArea.servedFromStore).toBe(true);
    expect(areasServedFromStore().has('signIn')).toBe(true);
  });
});
