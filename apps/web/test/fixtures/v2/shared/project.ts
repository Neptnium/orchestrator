import { ProjectSchema, type Project } from '@app/protocol';
import { fixtureId, fixtureTime } from './ids.ts';

/** The sample project as the API returns it, plus its workspace path (not in the protocol). */
export interface V2ProjectFixture extends Project {
  /** Workspace path shown in the UI; SPEC.md: never a real home folder. */
  path: string;
}

/**
 * The sample project of SPEC.md: the user's CTF project `cctf-2` (schema
 * defaults applied). Its settings are the settings mockups'
 * (`preview/V2Settings-*.html`): it follows the remote's default branch,
 * workers and the orchestrator run Claude Code on "Opus 5.5 (1M context)",
 * reviews run Codex on "GPT-6.2-Sol" (models of the shared driver catalog),
 * new workers start with auto review off, and Setup has the mockup's two
 * steps.
 */
export const project: V2ProjectFixture = {
  ...ProjectSchema.parse({
    id: fixtureId(5, 1),
    name: 'cctf-2',
    repoUrl: 'https://git.example.com/you/cctf-2.git',
    defaultBranch: 'main',
    defaultBranchAuto: true,
    branchPrefix: 'ao',
    color: '#7b61ff',
    initial: 'c',
    settings: {
      agents: {
        worker: {
          driver: 'claude-code',
          model: 'opus-5.5-1m',
          effort: 'high',
          approvalMode: 'auto',
        },
        orchestrator: {
          driver: 'claude-code',
          model: 'opus-5.5-1m',
          effort: 'high',
          approvalMode: 'auto',
        },
        reviewer: { driver: 'codex', model: 'gpt-6.2-sol', effort: null, approvalMode: 'auto' },
      },
      scripts: {
        setup: [
          { command: 'pnpm install --frozen-lockfile', timeLimitMinutes: 30 },
          { command: 'python3 tools/gzctf.py check', timeLimitMinutes: 10 },
        ],
        cleanup: [{ command: 'docker compose down', timeLimitMinutes: 2 }],
      },
    },
    createdAt: fixtureTime(-24 * 60),
    updatedAt: fixtureTime(0),
  }),
  path: '~/code/cctf-2',
};

/**
 * The project without the fixture-only fields, as `GET /api/projects` returns it.
 *
 * @returns The protocol `Project`.
 */
export function projectRecord(): Project {
  const { path: _path, ...record } = project;
  return record;
}
