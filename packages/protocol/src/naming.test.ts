import { describe, expect, it } from 'vitest';
import { APP_DISPLAY_NAME, APP_SLUG } from './naming.js';

describe('naming', () => {
  it('slug is lowercase and url safe', () => {
    expect(APP_SLUG).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(APP_DISPLAY_NAME.length).toBeGreaterThan(0);
  });
});
