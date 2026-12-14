import { describe, expect, it } from 'vitest';
import { MeSchema, ProfileUpdateSchema } from './api.js';

describe('account profile schemas', () => {
  it('accepts both older Me responses and a populated profile', () => {
    const account = { id: '14813a8e-1de3-4f3d-af8f-5e4d59072ef8', email: 'account@example.com' };
    const profile = { displayName: 'A Name', avatarUrl: '/api/auth/me/avatar?v=version' };
    expect(MeSchema.parse(account)).toEqual(account);
    expect(MeSchema.parse({ ...account, ...profile })).toEqual({ ...account, ...profile });
  });

  it('trims names, accepts clearing, and rejects invalid or untargeted updates', () => {
    expect(ProfileUpdateSchema.parse({ displayName: '  A Name  ' })).toEqual({
      displayName: 'A Name',
    });
    expect(ProfileUpdateSchema.parse({ displayName: null })).toEqual({ displayName: null });
    expect(ProfileUpdateSchema.safeParse({ displayName: ` ${'a'.repeat(64)} ` }).success).toBe(
      true,
    );
    for (const displayName of [' ', 'a'.repeat(65), 'A\0Name']) {
      expect(ProfileUpdateSchema.safeParse({ displayName }).success).toBe(false);
    }
    expect(ProfileUpdateSchema.safeParse({ displayName: 'A Name', userId: 'other' }).success).toBe(
      false,
    );
  });
});
