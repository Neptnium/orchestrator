/**
 * A project of the V2 design. The protocol has no project schema yet (it
 * comes with the projects work), so this shape is local to the fixtures.
 */
export interface V2ProjectFixture {
  /** Project name shown in the sidebar. */
  name: string;
  /** Workspace path; SPEC.md: never a real home folder. */
  path: string;
  /** Repository the sessions clone (an example host, not a real one). */
  repoUrl: string;
  /** Avatar tile colour and initial of the sidebar row. */
  avatar: { color: string; initial: string };
  /** Prefix of session branches (`ao/<slug>/root`). */
  sessionPrefix: string;
}

/** The sample project of SPEC.md: the user's CTF project `cctf-2`. */
export const project: V2ProjectFixture = {
  name: 'cctf-2',
  path: '~/code/cctf-2',
  repoUrl: 'https://git.example.com/you/cctf-2.git',
  avatar: { color: '#7b61ff', initial: 'c' },
  sessionPrefix: 'ao',
};
