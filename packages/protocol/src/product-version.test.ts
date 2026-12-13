import { expect, it } from 'vitest';
import { PRODUCT_VERSION } from './product-version.js';
import { PROTOCOL_VERSION } from './common.js';
import { isCompatibleProtocol } from './runner.js';

it('exposes a semantic release version', () => {
  expect(PRODUCT_VERSION).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
});

it('requires the same wire protocol version in both directions', () => {
  expect(isCompatibleProtocol(PROTOCOL_VERSION)).toBe(true);
  expect(isCompatibleProtocol(PROTOCOL_VERSION - 1)).toBe(false);
  expect(isCompatibleProtocol(PROTOCOL_VERSION + 1)).toBe(false);
});
