import {
  PullRequestDocumentSchema,
  SessionIssueDocumentSchema,
  type SessionDetail,
  type PullRequestDocument,
  type SessionIssueDocument,
} from '@app/protocol';
import { FIXTURE_NOW, fixtureTime } from '../../shared/ids.ts';
import { sessionDetail, workerBySlug } from '../../shared/sessions.ts';
import githubFlavoured from './github-flavoured-markdown.txt?raw';

/** The session started from an issue: the christmas-bauble worker. */
export const ISSUE_SESSION_SLUG = 'christmas-bauble';

/** GitHub repository in the owner’s adjacent PR and issue link example. */
export const BEAM_VOICE_REPO = 'https://github.com/Beam-Voice/BeamVoice-Server';

/**
 * Session snapshot for the BeamVoice link-preview example.
 * @returns The same repository and replay boundary for REST and SSE.
 */
export function beamVoiceSessionDetail(): SessionDetail {
  const worker = workerBySlug(ISSUE_SESSION_SLUG);
  return { ...sessionDetail(worker), repoUrl: BEAM_VOICE_REPO, lastSeq: 2 };
}

/** Its issue, as `GET /api/sessions/:id/issue` answers. */
export const sampleIssue: SessionIssueDocument = SessionIssueDocumentSchema.parse({
  id: '41:904101',
  key: '#41',
  title: 'Reflet dans la boule de Noël : limiter les soumissions',
  url: 'https://git.example.com/you/cctf-2/issues/41',
  status: 'open',
  provider: 'github',
  body: [
    'Les équipes peuvent deviner la rue en boucle : il faut **3 soumissions** au plus par équipe.',
    '',
    '- Ajouter `[challenge.limits]` dans `challenge.toml`',
    '- Vérifier avec `python3 tools/gzctf.py check`',
  ].join('\n'),
  labels: ['forensics', 'scoring'],
  assignees: ['you'],
  author: 'lutin-en-chef',
  createdAt: fixtureTime(-1440),
  updatedAt: fixtureTime(60),
  comments: [
    {
      id: '9001',
      author: 'lutin-en-chef',
      body: 'Le proxy doit appliquer la même limite.',
      createdAt: fixtureTime(-600),
    },
    {
      id: '9002',
      author: 'you',
      body: 'Fait dans la PR #94, avec un script `lua` pour le proxy.',
      createdAt: fixtureTime(100),
    },
  ],
  commentCount: 2,
  readAt: FIXTURE_NOW,
});

/** Repository of the sample issue, as its web address. */
const SAMPLE_REPOSITORY = 'https://git.example.com/you/cctf-2';

/**
 * The address GitHub's image proxy serves a third-party image from: its
 * host, a signature (not a real one here) and the image's address in hex.
 *
 * @param source - Address written in the body.
 * @returns The proxied address.
 */
function proxied(source: string): string {
  const hex = Array.from(new TextEncoder().encode(source), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `https://camo.githubusercontent.com/fixture/${hex}`;
}

/** Third-party images of the GitHub-flavoured body, as written. */
const MARKDOWN_IMAGES = [
  'https://placehold.co/600x200/png',
  'https://img.shields.io/badge/status-test-brightgreen',
  'https://placehold.co/200x100/png',
  'https://placehold.co/400x100/222/fff/png?text=Dark',
  'https://placehold.co/400x100/eee/000/png?text=Light',
  'https://example.com/introuvable.png',
];

/**
 * The same issue with a body that uses every element of GitHub-flavoured
 * Markdown (`github-flavoured-markdown.txt`: the body of a real test issue,
 * kept as text so that no formatter rewrites it; the
 * acceptance fixture of the renderer), and what GitHub's own rendering
 * resolves in it: each image behind its image proxy, `#1` as an issue of the
 * repository and `octocat/Hello-World#1` as a pull request.
 */
export const markdownIssue: SessionIssueDocument = SessionIssueDocumentSchema.parse({
  ...sampleIssue,
  title: 'Rendu Markdown : tous les éléments',
  body: githubFlavoured,
  rendered: {
    images: MARKDOWN_IMAGES.map((source) => ({ source, url: proxied(source) })),
    links: [
      { text: '#1', url: `${SAMPLE_REPOSITORY}/issues/1` },
      { text: 'octocat/Hello-World#1', url: 'https://git.example.com/octocat/Hello-World/pull/1' },
    ],
  },
  comments: [
    {
      id: '9101',
      author: 'lutin-en-chef',
      body: [
        'Suite de #1 :tada: avec une note[^1], la couleur `#0969DA` et $a^2 + b^2 = c^2$.',
        '',
        '> [!TIP]',
        '> Un commentaire se dessine comme la description.',
        '',
        '[^1]: Dans un commentaire.',
      ].join('\n'),
      rendered: { images: [], links: [{ text: '#1', url: `${SAMPLE_REPOSITORY}/issues/1` }] },
      createdAt: fixtureTime(-600),
    },
  ],
  commentCount: 1,
});

/** The same issue with a long body and more comments than the view lists. */
export const longIssue: SessionIssueDocument = SessionIssueDocumentSchema.parse({
  ...sampleIssue,
  title: `${sampleIssue.title} — ${'et une description qui ne tient pas sur une ligne '.repeat(3)}`,
  body: Array.from({ length: 40 }, (_, n) => `Paragraphe ${String(n + 1)} de la description.`).join(
    '\n\n',
  ),
  commentCount: 57,
});

/** Description and changed files of a session's pull request. */
export const samplePullRequestDocument: PullRequestDocument = PullRequestDocumentSchema.parse({
  number: 94,
  url: 'https://git.example.com/you/cctf-2/pull/94',
  body: [
    'Limite les soumissions du challenge **Reflet dans la boule de Noël**.',
    '',
    '## Changements',
    '',
    '- `challenge.toml` : `[challenge.limits]` avec `submissions = 3`',
    '- `WRITEUP.md` : la rue de départ se lit dans le reflet',
    '',
    'Closes #41.',
  ].join('\n'),
  files: [
    {
      path: 'forensics_medium_christmas-bauble_qr/challenge.toml',
      previousPath: null,
      status: 'modified',
      additions: 3,
      deletions: 0,
    },
    {
      path: 'forensics_medium_christmas-bauble_qr/README.md',
      previousPath: 'forensics_medium_christmas-bauble_qr/README.2.md',
      status: 'renamed',
      additions: 1,
      deletions: 1,
    },
    {
      path: 'forensics_medium_christmas-bauble_qr/WRITEUP.md',
      previousPath: null,
      status: 'added',
      additions: 2,
      deletions: 0,
    },
  ],
  filesTruncated: false,
  readAt: FIXTURE_NOW,
});

/** Session id of the issue-backed worker. */
export function issueSessionId(): string {
  return workerBySlug(ISSUE_SESSION_SLUG).summary.id;
}
