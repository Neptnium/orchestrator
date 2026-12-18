import { describe, expect, it } from 'vitest';
import { PinListSchema, PinResourceSchema, ReorderPinsSchema } from './pins.js';

const id = 'a9040a36-6140-41bd-b20c-5f4237516510';

describe('sidebar pins', () => {
  it('parses personal pin metadata for both resource kinds', () => {
    const pinnedAt = '2026-12-18T12:00:00.000Z';
    const pins = [
      { kind: 'project', id, pinnedAt, position: null },
      { kind: 'session', id, pinnedAt, position: 0 },
    ];
    expect(PinListSchema.parse(pins)).toEqual(pins);
    expect(PinResourceSchema.safeParse({ kind: 'sandbox', id }).success).toBe(false);
    expect(PinListSchema.safeParse([{ ...pins[0], position: -1 }]).success).toBe(false);
    expect(PinListSchema.safeParse([{ ...pins[0], pinnedAt: 'yesterday' }]).success).toBe(false);
  });

  it('requires a single session scope and unique resource ids', () => {
    const personalSessions = { kind: 'session', projectId: null, ids: [id] };
    expect(ReorderPinsSchema.parse(personalSessions)).toEqual(personalSessions);
    expect(ReorderPinsSchema.safeParse({ kind: 'session', ids: [id] }).success).toBe(false);
    expect(ReorderPinsSchema.safeParse({ kind: 'project', projectId: id, ids: [id] }).success).toBe(
      false,
    );
    expect(
      ReorderPinsSchema.safeParse({ kind: 'project', ids: [id, id.toUpperCase()] }).success,
    ).toBe(false);
  });
});
