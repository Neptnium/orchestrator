import { describe, expect, it } from 'vitest';
import { projectRecord } from '../../../test/fixtures/v2/shared/project.ts';
import { changeApplied, optimisticProject, sameValue } from './project-patch';

describe('project patch', () => {
  const project = projectRecord();

  it('shows a change before the server answers, settings patched as the server will', () => {
    const next = optimisticProject(project, {
      name: '  cctf-3 ',
      settings: { agents: { reviewer: { ...project.settings.agents.worker } } },
    });
    expect(next.name).toBe('cctf-3');
    expect(next.settings.agents.reviewer).toEqual(project.settings.agents.worker);
    expect(next.settings.agents.worker).toEqual(project.settings.agents.worker);
    expect(next.updatedAt).toBe(project.updatedAt);
    expect(optimisticProject(project, { defaultBranch: 'dev' })).toMatchObject({
      defaultBranch: 'dev',
      defaultBranchAuto: false,
    });
  });

  it('tells an answer that ignored the change (an older server) from one that applied it', () => {
    const request = { settings: { workerAutomation: { autoReview: true } } };
    const expected = optimisticProject(project, request);
    expect(changeApplied(request, expected, project)).toBe(false);
    expect(changeApplied(request, expected, expected)).toBe(true);
    const auto = { defaultBranchAuto: false };
    expect(changeApplied(auto, optimisticProject(project, auto), project)).toBe(false);
  });

  it('compares values whatever their key order', () => {
    expect(sameValue({ a: 1, b: [1, { c: null }] }, { b: [1, { c: null }], a: 1 })).toBe(true);
    expect(sameValue({ a: 1 }, { a: 1, b: undefined })).toBe(true);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
  });
});
