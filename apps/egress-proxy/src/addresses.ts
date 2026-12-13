import { BlockList, isIP } from 'node:net';
import { NON_PUBLIC_IPV4_RANGES, NON_PUBLIC_IPV6_RANGES } from '@app/protocol';

/** Address ranges that are not the public internet (loopback, private, link-local, …). */
const NON_PUBLIC = ((): BlockList => {
  const list = new BlockList();
  for (const [network, prefix] of NON_PUBLIC_IPV4_RANGES) list.addSubnet(network, prefix, 'ipv4');
  for (const [network, prefix] of NON_PUBLIC_IPV6_RANGES) list.addSubnet(network, prefix, 'ipv6');
  return list;
})();

/**
 * Parses the non-public networks the proxy may still connect to
 * (`ORCH_EGRESS_PRIVATE_NETWORKS`).
 *
 * @param text - Comma- or space-separated IP addresses and CIDR ranges;
 *   undefined or empty for none.
 * @returns The networks.
 * @throws Error naming the first entry that is not an address or a range.
 */
export function parsePrivateNetworks(text: string | undefined): BlockList {
  const list = new BlockList();
  for (const entry of (text ?? '').split(/[\s,]+/).filter((word) => word !== '')) {
    const match = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(entry);
    const address = match?.[1] ?? '';
    const family = isIP(address);
    const prefix = match?.[2] === undefined ? undefined : Number(match[2]);
    if (family === 0 || (prefix !== undefined && prefix > (family === 4 ? 32 : 128))) {
      throw new Error(`expected IP addresses or CIDR ranges, got ${JSON.stringify(entry)}`);
    }
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) list.addAddress(address, type);
    else list.addSubnet(address, prefix, type);
  }
  return list;
}

/**
 * Builds the check of the addresses the proxy may connect to: public ones,
 * and non-public ones inside the operator's private networks.
 *
 * @remarks
 * Applied to the address the proxy connects to, after its own DNS lookup,
 * so a name the server allowed that resolves (or rebinds) to a private,
 * loopback or link-local address, such as a cloud metadata endpoint, is
 * refused. An IPv4-mapped IPv6 address is checked as its IPv4 address.
 *
 * @param privateNetworks - Non-public networks allowed anyway (`parsePrivateNetworks`).
 * @returns A function telling whether an address may be connected to.
 */
export function connectableAddresses(privateNetworks: BlockList): (address: string) => boolean {
  return (address) => {
    const family = isIP(address);
    if (family === 0) return false;
    const type = family === 4 ? 'ipv4' : 'ipv6';
    try {
      return !NON_PUBLIC.check(address, type) || privateNetworks.check(address, type);
    } catch {
      return false;
    }
  };
}
