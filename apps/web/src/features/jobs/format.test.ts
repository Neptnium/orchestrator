import { describe, expect, it } from 'vitest';
import { sampleJobs } from '../../../test/fixtures/v2/jobs/data';
import { filterJobs, jobDetail, jobTiming, NO_FILTERS } from './format';

const now = Date.parse('2026-12-19T10:00:00Z');

describe('jobs format', () => {
  it('says how long a job has been in its state, or when it is due', () => {
    expect(jobTiming({ since: '2026-12-19T09:18:00Z' }, now)).toBe('42m');
    expect(jobTiming({ since: '2026-12-19T07:55:00Z' }, now)).toBe('2h 5m');
    expect(jobTiming({ since: '2026-12-19T10:14:00Z' }, now)).toBe('in 14m');
  });

  it('fills in a detail line for rows without one', () => {
    const next = sampleJobs.find(({ kind }) => kind === 'automation_next')!;
    expect(jobDetail(next)).toBe('Next scheduled run');
    expect(jobDetail({ ...next, kind: 'input' })).toBe('Waiting for an answer');
    expect(jobDetail(sampleJobs[0]!)).toBe('Run the payments test suite');
  });

  it('matches every search word across title, detail, project and person', () => {
    expect(filterJobs(sampleJobs, { ...NO_FILTERS, search: 'ahmed backfill' })).toHaveLength(1);
    expect(filterJobs(sampleJobs, { ...NO_FILTERS, search: 'PAYMENTS suite' })).toHaveLength(1);
    expect(filterJobs(sampleJobs, { ...NO_FILTERS, group: 'queued' })).toHaveLength(1);
    expect(filterJobs(sampleJobs, NO_FILTERS)).toHaveLength(sampleJobs.length);
  });
});
