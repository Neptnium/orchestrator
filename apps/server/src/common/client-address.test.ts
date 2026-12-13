import { describe, expect, it } from 'vitest';
import { clientAddressBucket } from './client-address.js';

describe('client address buckets', () => {
  it('keeps IPv4 addresses, mapped ones included', () => {
    expect(clientAddressBucket('203.0.113.7')).toBe('203.0.113.7');
    expect(clientAddressBucket('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('puts every address of an IPv6 /64 in one bucket', () => {
    const bucket = clientAddressBucket('2001:db8:1:2::1');
    expect(bucket).toBe('2001:db8:1:2::/64');
    expect(clientAddressBucket('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(bucket);
    expect(clientAddressBucket('2001:db8:1:3::1')).not.toBe(bucket);
  });

  it('leaves text that is not an address as it is', () => {
    expect(clientAddressBucket('unknown')).toBe('unknown');
  });
});
