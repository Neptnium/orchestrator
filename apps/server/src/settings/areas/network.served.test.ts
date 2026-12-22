import { describe, expect, it } from 'vitest';
import { areasServedFromStore } from './index.js';
import { networkArea } from './network.js';

describe('the network area', () => {
  // The egress decision reads the allowed hosts from the store
  // (`readInstallationEgressRules`): the import takes ORCH_EGRESS_ALLOWLIST
  // one last time, then Settings › Network decides.
  it('is served from the store', () => {
    expect(networkArea.servedFromStore).toBe(true);
    expect(areasServedFromStore().has('network')).toBe(true);
  });
});
