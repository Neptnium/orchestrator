import type { EgressRule } from '@app/protocol';
import { parseEgressAllowlist } from '../../egress/egress-allowlist.js';
import type { InstallationSettingsArea } from './area.js';

/**
 * Writes an egress rule the way `parseEgressRule` reads it.
 * @param rule - A parsed rule.
 * @returns `host`, `*.domain`, `host:port` or `[v6]:port`.
 */
export function egressRuleText(rule: EgressRule): string {
  const host = rule.port !== null && rule.host.includes(':') ? `[${rule.host}]` : rule.host;
  return `${rule.wildcard ? '*.' : ''}${host}${rule.port === null ? '' : `:${String(rule.port)}`}`;
}

/** Network settings: the hosts sandboxes may reach in restricted egress mode. */
export const networkArea: InstallationSettingsArea<'network'> = {
  area: 'network',
  servedFromStore: false,
  fromConfig: ({ egress }) => {
    // ORCH_EGRESS_ALLOWLIST arrives parsed, its `default` word already
    // replaced by the built-in list: find that list again, the rest is what
    // the operator added.
    const builtIn = new Set(parseEgressAllowlist(undefined).map(egressRuleText));
    const allowed = egress.allowlist.map(egressRuleText);
    const all = new Set(allowed);
    const includesBuiltIn = [...builtIn].every((rule) => all.has(rule));
    return {
      'network.allowedHosts': {
        builtIn: includesBuiltIn,
        hosts: includesBuiltIn ? allowed.filter((rule) => !builtIn.has(rule)) : allowed,
      },
    };
  },
};
