import { describe, expect, it } from 'vitest';
import {
  BranchPrefixSchema,
  CreateProjectRequestSchema,
  DEFAULT_BRANCH_PREFIX,
  defaultProjectColor,
  defaultWorkspaceFolder,
  GitBranchNameSchema,
  MAX_SESSION_SLUG_LENGTH,
  PROJECT_COLORS,
  ProjectColorSchema,
  ProjectInitialSchema,
  projectInitial,
  ProjectListSchema,
  ProjectSchema,
  ProjectScopeSchema,
  ProjectSettingsSchema,
  sessionSlug,
  UpdateProjectRequestSchema,
  workerBranchName,
  WorkspaceFolderNameSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const TS = '2026-12-10T22:00:00.000Z';
const REPO = 'https://github.com/octocat/Hello-World.git';

describe('project schemas', () => {
  it('parses a project and defaults settings and archivedAt', () => {
    const project = ProjectSchema.parse({
      id: ID,
      name: 'cctf-2',
      repoUrl: REPO,
      defaultBranch: 'main',
      branchPrefix: 'orch',
      color: '#7b61ff',
      initial: 'c',
      createdAt: TS,
      updatedAt: TS,
    });
    expect(project.settings).toEqual(ProjectSettingsSchema.parse({}));
    expect(project.defaultBranchAuto).toBe(false);
    expect(project.archivedAt).toBeNull();
    expect(ProjectListSchema.parse([project])).toEqual([project]);
    expect(ProjectSchema.safeParse({ ...project, id: 'x' }).success).toBe(false);
  });

  it('applies creation defaults and validates fields', () => {
    expect(CreateProjectRequestSchema.parse({ name: ' cctf-2 ', repoUrl: REPO })).toEqual({
      name: 'cctf-2',
      repoUrl: REPO,
      branchPrefix: DEFAULT_BRANCH_PREFIX,
    });
    const valid = { name: 'p', repoUrl: REPO };
    expect(CreateProjectRequestSchema.safeParse({ ...valid, name: '' }).success).toBe(false);
    expect(CreateProjectRequestSchema.safeParse({ ...valid, repoUrl: 'git@x:y.git' }).success).toBe(
      false,
    );
    expect(CreateProjectRequestSchema.safeParse({ ...valid, color: '#ABCDEF' }).success).toBe(
      false,
    );
    expect(
      CreateProjectRequestSchema.parse({ ...valid, defaultBranch: 'develop', initial: 'P' }),
    ).toMatchObject({ defaultBranch: 'develop', initial: 'P' });
  });

  it('needs at least one field to update, and never the repository', () => {
    expect(UpdateProjectRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateProjectRequestSchema.safeParse({ name: undefined }).success).toBe(false);
    expect(UpdateProjectRequestSchema.parse({ archived: true })).toEqual({ archived: true });
    expect(UpdateProjectRequestSchema.parse({ repoUrl: REPO, name: 'x' })).toEqual({ name: 'x' });
    expect(UpdateProjectRequestSchema.safeParse({ branchPrefix: 'Bad' }).success).toBe(false);
  });

  it('uses the single primary checkout for the compatibility fields', () => {
    const repositories = [
      { repoUrl: REPO, primary: false },
      { repoUrl: 'https://git.example.com/team/api', primary: true, defaultBranch: 'trunk' },
    ];
    const request = { name: 'Two repositories', repositories };
    expect(CreateProjectRequestSchema.parse(request)).toMatchObject({
      repoUrl: repositories[1]?.repoUrl,
      defaultBranch: 'trunk',
      repositories,
    });
    expect(CreateProjectRequestSchema.safeParse({ ...request, repoUrl: REPO }).success).toBe(false);
    expect(
      CreateProjectRequestSchema.safeParse({
        ...request,
        repositories: [{ ...repositories[0], primary: false }],
      }).success,
    ).toBe(false);
  });

  it('derives safe workspace folders from repository names', () => {
    expect(defaultWorkspaceFolder('group/subgroup/api-service')).toBe('api-service');
    expect(defaultWorkspaceFolder('group/.')).toBe('repository');
    expect(defaultWorkspaceFolder('weird repo.')).toBe('weird-repo');
    for (const unsafe of ['..', '.git', '/absolute', 'folder/child', 'folder\\child']) {
      expect(WorkspaceFolderNameSchema.safeParse(unsafe).success).toBe(false);
    }
  });

  it('accepts a project id or "none" as scope', () => {
    expect(ProjectScopeSchema.parse(ID)).toBe(ID);
    expect(ProjectScopeSchema.parse('none')).toBe('none');
    expect(ProjectScopeSchema.safeParse('all').success).toBe(false);
  });
});

describe('field schemas', () => {
  it.each([
    ['main', true],
    ['feature/login-v2', true],
    ['release_1.2', true],
    ['', false],
    ['-main', false],
    ['a..b', false],
    ['a//b', false],
    ['a/', false],
    ['main.', false],
    ['.hidden', false],
    ['a/.b', false],
    ['x.lock', false],
    ['with space', false],
    ['tilde~1', false],
  ])('branch name %j valid: %s', (value, valid) => {
    expect(GitBranchNameSchema.safeParse(value).success).toBe(valid);
  });

  it.each([
    ['orch', true],
    ['ao', true],
    ['team-a', true],
    ['a', true],
    ['', false],
    ['-a', false],
    ['a-', false],
    ['Upper', false],
    ['a/b', false],
    ['x'.repeat(33), false],
  ])('branch prefix %j valid: %s', (value, valid) => {
    expect(BranchPrefixSchema.safeParse(value).success).toBe(valid);
  });

  it('validates colours and initials', () => {
    expect(ProjectColorSchema.safeParse('#7b61ff').success).toBe(true);
    expect(ProjectColorSchema.safeParse('7b61ff').success).toBe(false);
    expect(ProjectInitialSchema.parse(' c ')).toBe('c');
    expect(ProjectInitialSchema.safeParse('ab').success).toBe(true);
    expect(ProjectInitialSchema.safeParse('é').success).toBe(true);
    expect(ProjectInitialSchema.safeParse('abc').success).toBe(false);
    expect(ProjectInitialSchema.safeParse('  ').success).toBe(false);
  });
});

describe('project helpers', () => {
  it('picks a stable palette colour from the name', () => {
    const color = defaultProjectColor('cctf-2');
    expect(PROJECT_COLORS).toContain(color);
    expect(defaultProjectColor('cctf-2')).toBe(color);
    for (const color of PROJECT_COLORS)
      expect(ProjectColorSchema.safeParse(color).success).toBe(true);
    const spread = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(defaultProjectColor));
    expect(spread.size).toBeGreaterThan(1);
  });

  it('takes the first character as initial', () => {
    expect(projectInitial('cctf-2')).toBe('c');
    expect(projectInitial('  Écho')).toBe('É');
    expect(projectInitial('')).toBe('?');
    expect(ProjectInitialSchema.safeParse(projectInitial('🎄 tree')).success).toBe(true);
  });

  it.each([
    ['elf-run', 'elf-run'],
    ['Fix login (v2)', 'fix-login-v2'],
    ['Reflet dans la boule de Noël', 'reflet-dans-la-boule-de-noel'],
    ['  --weird__name--  ', 'weird-name'],
    ['日本語', 'session'],
    ['', 'session'],
  ])('slugs %j as %j', (name, slug) => {
    expect(sessionSlug(name)).toBe(slug);
  });

  it('keeps slugs short and never ending with a dash', () => {
    const slug = sessionSlug(`${'a'.repeat(39)} b`);
    expect(slug.length).toBeLessThanOrEqual(MAX_SESSION_SLUG_LENGTH);
    expect(slug.endsWith('-')).toBe(false);
  });

  it('builds valid worker branch names', () => {
    expect(workerBranchName('orch', 'elf-run')).toBe('orch/elf-run/root');
    for (const name of ['Fix login (v2)', '', '日本語', 'x'.repeat(100)]) {
      const branch = workerBranchName(DEFAULT_BRANCH_PREFIX, sessionSlug(name));
      expect(GitBranchNameSchema.safeParse(branch).success, branch).toBe(true);
    }
  });
});
