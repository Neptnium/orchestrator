import type { EgressRule } from '@app/protocol';
import { parseEgressAllowlist } from '../../egress/egress-allowlist.js';
import type { InstallationSettingsArea } from './area.js';

function ruleKey(rule: EgressRule): string {
  return `${rule.wildcard ? '*.' : ''}${rule.host}|${String(rule.port ?? '')}`;
}

/** Network settings: the hosts sandboxes may reach in restricted egress mode. */
export const networkArea: InstallationSettingsArea<'network'> = {
  area: 'network',
  // The egress decision reads the store (`readInstallationEgressRules`).
  servedFromStore: true,
  fromConfig: ({ egress }) => {
    // ORCH_EGRESS_ALLOWLIST arrives parsed, its `default` word already
    // replaced by the built-in list: find that list again, the rest is what
    // the operator added.
    const builtIn = new Set(parseEgressAllowlist(undefined).map(ruleKey));
    const allowed = new Set(egress.allowlist.map(ruleKey));
    const includesBuiltIn = [...builtIn].every((key) => allowed.has(key));
    return {
      'network.allowedHosts': {
        builtIn: includesBuiltIn,
        rules: egress.allowlist
          .filter((rule) => !includesBuiltIn || !builtIn.has(ruleKey(rule)))
          .map(({ host, wildcard, port }) => ({ host, wildcard, port })),
      },
    };
  },
};
