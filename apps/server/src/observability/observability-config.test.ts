import { describe, expect, it } from 'vitest';
import { tracingLogFields } from './observability-config.js';

describe('tracingLogFields', () => {
  it('names the collector by its origin only: a signed URL or a query-string key stays out of the logs', () => {
    const fields = tracingLogFields({
      endpoint: 'https://otel.example:4318/v1/traces?api-key=s3cr3t-value&sig=abc',
      headers: { authorization: 'Bearer header-secret' },
      sampleRatio: 0.5,
      serviceName: 'test-server',
    });
    expect(fields).toEqual({
      collector: 'https://otel.example:4318',
      sampleRatio: 0.5,
      serviceName: 'test-server',
    });
    expect(JSON.stringify(fields)).not.toMatch(/s3cr3t|sig=|header-secret|v1\/traces/);
  });
});
