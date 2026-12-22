import { describe, expect, it } from 'vitest';
import { agentsArea } from './agents.js';
import { areasServedFromStore } from './index.js';

describe('the agents area', () => {
  // Settings, Agents and models: `readModelRouting` gives every model route
  // check the gateway-only switch and the direct addresses from the store.
  it('is served from the store', () => {
    expect(agentsArea.servedFromStore).toBe(true);
    expect(areasServedFromStore().has('agents')).toBe(true);
  });
});
