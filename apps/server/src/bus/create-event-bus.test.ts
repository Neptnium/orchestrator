import { describe, expect, it, vi } from 'vitest';
import { JsonLogger } from '../common/logger.js';
import { loadConfig } from '../config/config.js';
import { createEventBus } from './create-event-bus.js';
import { InMemoryEventBus } from './in-memory-event-bus.js';

const base = {
  ORCH_DATABASE_URL: 'postgres://x',
  ORCH_ADMIN_EMAIL: 'admin@example.com',
  ORCH_ADMIN_PASSWORD: 'long-enough',
};

describe('createEventBus', () => {
  it('warns once when the deprecated ORCH_EVENT_BUS contradicts ORCH_REDIS_URL', async () => {
    const logger = new JsonLogger('error');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const config = loadConfig({
      ...base,
      ORCH_EVENT_BUS: 'memory',
      ORCH_REDIS_URL: 'redis://:secret@redis:6379',
    });
    expect(await createEventBus(config, logger)).toBeInstanceOf(InMemoryEventBus);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/ORCH_EVENT_BUS=memory/);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('secret');
  });

  it('stays silent without a contradiction', async () => {
    const logger = new JsonLogger('error');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(await createEventBus(loadConfig(base), logger)).toBeInstanceOf(InMemoryEventBus);
    expect(warn).not.toHaveBeenCalled();
  });
});
