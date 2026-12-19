import {
  WorkspaceApiErrorSchema,
  WorkspaceFileSchema,
  WorkspaceGitSummarySchema,
  WorkspaceListingSchema,
  WORKSPACE_ERROR_HTTP_STATUS,
  isWorkspacePath,
  type SessionDetail,
  type WorkspaceErrorCode,
  type WorkspaceFile,
  type WorkspaceGitState,
  type WorkspaceGitSummary,
  type WorkspaceListing,
} from '@app/protocol';
import type { MockResponse } from '../../../contracts.ts';
import { workerBySlug } from '../../../shared/sessions.ts';

/*
 * The workspace of the cctf-2 sessions, as the runner would list it
 * (docs/protocol.md, "Workspace RPC"): the project's folders of
 * V2WorkerFiles.html, one modified file (README.md) and one new file
 * (challenges/IDEAS.md), an ignored virtualenv, a log too long to preview
 * whole, binary files and a long file name. Every answer goes through its
 * protocol schema. The project-less chat has an empty workspace outside any
 * repository; santa-badge's runner never answers in time (the error state).
 */

/** A file of the fixture tree. */
interface FileNode {
  kind: 'file';
  /** Git state; `clean` when left out. */
  git?: WorkspaceGitState;
  /** Text content (the whole file, or its start when `size` is larger). */
  text?: string;
  /** Size in bytes, when it differs from the text's (binary, cut). */
  size?: number;
}

/** A directory of the fixture tree. */
interface DirectoryNode {
  kind: 'directory';
  /** Git state; `clean` when left out. */
  git?: WorkspaceGitState;
  children: Record<string, TreeNode>;
}

/** A node of the fixture tree. */
type TreeNode = FileNode | DirectoryNode;

/**
 * A text file.
 *
 * @param lines - Its lines (a final newline is added).
 * @param git - Git state.
 * @returns The node.
 */
function text(lines: string[], git?: WorkspaceGitState): FileNode {
  return { kind: 'file', text: `${lines.join('\n')}\n`, git };
}

/**
 * A binary file.
 *
 * @param size - Size in bytes.
 * @param git - Git state.
 * @returns The node.
 */
function binary(size: number, git?: WorkspaceGitState): FileNode {
  return { kind: 'file', size, git };
}

/**
 * A directory.
 *
 * @param children - Entries by name.
 * @param git - Git state.
 * @returns The node.
 */
function dir(children: Record<string, TreeNode>, git?: WorkspaceGitState): DirectoryNode {
  return { kind: 'directory', children, git };
}

/** The start of the reindeer tracker's broker log: 2.3 MB on disk, cut in the preview. */
const BROKER_LOG = Array.from({ length: 160 }, (_, index) => {
  const reindeer = String((index % 9) + 1).padStart(2, '0');
  const second = String(13 + (index % 47)).padStart(2, '0');
  return `2026-12-08T07:42:${second}Z mosquitto[1]: Received PUBLISH from reindeer-${reindeer} (d0, q1, r0, m${index + 1}, 'north-pole/reindeer/${reindeer}/gps', ... (61 bytes))`;
});

/** Path of the file whose preview is cut. */
export const TRUNCATED_FILE = 'challenges/iot_multi_reindeer-tracker_qr/broker/capture.log';

/** Path of a binary file. */
export const BINARY_FILE = 'challenges/forensics_medium_christmas-bauble_qr/files/bauble.png';

/** Path of the new file (untracked), selected in V2WorkerFiles.html. */
export const NEW_FILE = 'challenges/IDEAS.md';

/** Path of the modified file. */
export const MODIFIED_FILE = 'README.md';

/** The cctf-2 workspace. */
const CCTF2: DirectoryNode = dir({
  '.claude': dir({
    'settings.json': text([
      '{',
      '  "permissions": { "allow": ["Bash(python tools/checker.py:*)"] }',
      '}',
    ]),
  }),
  '.github': dir({
    workflows: dir({
      'ci.yml': text([
        'name: checks',
        'on: [push, pull_request]',
        'jobs:',
        '  challenges:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: python tools/checker.py challenges/',
      ]),
    }),
  }),
  '.venv': dir(
    {
      bin: dir({ python: binary(16_632, 'ignored') }, 'ignored'),
      'pyvenv.cfg': text(['home = /usr/bin', 'version = 3.12.7'], 'ignored'),
    },
    'ignored',
  ),
  challenges: dir(
    {
      'forensics_medium_christmas-bauble_qr': dir({
        'challenge.toml': text([
          'title = "Reflet dans la boule de Noël"',
          'category = "forensics"',
          'difficulty = "medium"',
          'points = 300',
          'flag = "ENC[AES256_GCM,data:4kq…,type:str]"',
        ]),
        'README.md': text([
          '# Reflet dans la boule de Noël',
          '',
          "Une photo de sapin. Dans la boule rouge, on devine l'écran du lutin.",
        ]),
        files: dir({ 'bauble.png': binary(1_843_201) }),
      }),
      'iot_easy_toy-debug-port_qr': dir({
        'challenge.toml': text(['title = "Port de debug UART"', 'points = 100']),
        'README.md': text(['# Port de debug UART', '', 'Capture logique du jouet, 115200 bauds.']),
        'uart_capture.sal': binary(418_304),
      }),
      'iot_multi_reindeer-tracker_qr': dir({
        broker: dir({
          'capture.log': { kind: 'file', text: `${BROKER_LOG.join('\n')}\n`, size: 2_457_600 },
          'mosquitto.conf': text([
            'listener 1883',
            'allow_anonymous false',
            'password_file /mosquitto/passwd',
          ]),
        }),
        'challenge.toml': text(['title = "Broker MQTT des rennes"', 'points = 400']),
        'docker-compose.yml': text([
          'services:',
          '  broker:',
          '    image: eclipse-mosquitto:2.0.20',
          '    ports: ["1883:1883"]',
        ]),
      }),
      'osint_multi_speed-trap_qr': dir({
        'challenge.toml': text(['title = "Radar et plaque floutée"', 'points = 350']),
        'README.md': text([
          '# Radar et plaque floutée',
          '',
          'Retrouver la plaque à partir du flou de bougé.',
        ]),
        files: dir({
          'radar_capture_2026-12-08T07-42-13Z_plate-blurred_highres_final_v3.jpg':
            binary(3_211_766),
        }),
      }),
      'stego_multi_cropped-out_qr': dir({
        'challenge.toml': text(['title = "Recadrage raté, EXIF et aCropalypse"', 'points = 450']),
        'solve.py': text([
          '#!/usr/bin/env python3',
          '"""Solution de cropped-out : reconstitue la fin de l\'image recadrée (aCropalypse)."""',
          'from pathlib import Path',
          '',
          'TRAILER = bytes.fromhex("0000000049454e44ae426082")',
          'LEAKED_IDAT = bytes.fromhex("789cedc1010d000000c2a0f74f6d0e37a00000000000000000000000000000000000000000000000000000000000be0d210001789cedc1010d000000c2a0f74f6d0e37a000000000000000000000000000")',
          '',
          '',
          'def recover(path: Path) -> bytes:',
          '    data = path.read_bytes()',
          '    end = data.index(TRAILER) + len(TRAILER)',
          '    return data[end:]',
          '',
          '',
          'if __name__ == "__main__":',
          '    tail = recover(Path("files/cropped.png"))',
          '    print(f"{len(tail)} octets après IEND")',
        ]),
      }),
      'IDEAS.md': text(
        [
          '# Idées de challenges',
          '',
          '- **sleigh-bus** (IoT multi) : trames CAN du traîneau, retrouver la vitesse maximale.',
          '- **north-pole-dns** (network medium) : exfiltration par requêtes DNS TXT.',
          '- **gingerbread-firmware** (reverse easy) : firmware ESP32, mot de passe en clair.',
          '- **advent-qr** (stego easy) : 24 QR codes partiels à recomposer.',
        ],
        'new',
      ),
    },
    'modified',
  ),
  infra: dir({
    ansible: dir({ 'playbook.yml': text(['- hosts: ctfd', '  roles: [ctfd, challenges]']) }),
    'README.md': text([
      '# Infra',
      '',
      'CTFd et services des challenges IoT, déployés avec Ansible.',
    ]),
  }),
  tools: dir({
    __pycache__: dir({ 'checker.cpython-312.pyc': binary(6_204, 'ignored') }, 'ignored'),
    'can_dissector.lua': text([
      '-- Dissecteur Wireshark des trames CAN du traîneau (challenge sleigh-bus).',
      'local sleigh = Proto("sleigh", "Sleigh CAN bus")',
      '',
      'local f_speed = ProtoField.uint16("sleigh.speed", "Vitesse (km/h)", base.DEC)',
      'local f_reindeer = ProtoField.uint8("sleigh.reindeer", "Rennes attelés")',
      'sleigh.fields = { f_speed, f_reindeer }',
      '',
      'function sleigh.dissector(buffer, pinfo, tree)',
      '  if buffer:len() < 3 then return 0 end',
      '  pinfo.cols.protocol = "SLEIGH"',
      '  local subtree = tree:add(sleigh, buffer(), "Trame du traîneau")',
      '  subtree:add(f_speed, buffer(0, 2))',
      '  subtree:add(f_reindeer, buffer(2, 1))',
      '  return 3',
      'end',
      '',
      'DissectorTable.get("can.subdissector"):add_for_decode_as(sleigh)',
    ]),
    'checker.py': text([
      '"""Vérifie les dossiers de challenges : challenge.toml complet, flag chiffré."""',
      'import sys',
      '',
      'for folder in sys.argv[1:]:',
      '    print(f"ok {folder}")',
    ]),
  }),
  '.gitattributes': text(['*.png binary', '*.sal binary']),
  '.gitignore': text(['.venv/', '__pycache__/', '*.pyc']),
  '.sops.yaml': text([
    'creation_rules:',
    '  - path_regex: challenges/.*/challenge\\.toml',
    '    age: age1qz…',
  ]),
  'CLAUDE.md': text(['# Consignes', '', 'Un dossier par challenge, flags chiffrés avec sops.']),
  'CONTRIBUTING.md': text(['# Contribuer', '', 'Une branche et une pull request par challenge.']),
  'README.md': text(
    [
      '# cctf-2',
      '',
      'Les challenges du CTF de Noël 2026 : OSINT, forensics, stéganographie et IoT.',
      '',
      '## Structure',
      '',
      '- `challenges/` : un dossier par challenge (`<catégorie>_<difficulté>_<nom>_qr`).',
      '- `infra/` : déploiement du CTFd et des services des challenges IoT.',
      '- `tools/` : vérification des flags et des fichiers `challenge.toml`.',
      '',
      '## Ajouter un challenge',
      '',
      '1. Copier un dossier existant et le renommer.',
      '2. Remplir `challenge.toml` (titre, auteur, points, flag chiffré avec sops).',
      '3. Lancer `python tools/checker.py challenges/<dossier>`.',
    ],
    'modified',
  ),
  'RULES.md': text(['# Règles', '', 'Format du flag : `cctf{...}`.']),
  'SCORING.md': text(['# Points', '', 'Score dynamique, de 500 à 100 points.']),
  'game.toml': text([
    'name = "cctf-2"',
    'start = 2026-12-20T18:00:00+01:00',
    'end = 2026-12-22T18:00:00+01:00',
  ]),
});

/** An empty workspace (the project-less chat). */
const EMPTY: DirectoryNode = dir({});

/** Which workspace a session has, and whether it is a repository. */
interface SessionWorkspace {
  root: DirectoryNode;
  repository: boolean;
}

/**
 * The workspace of a fixture session.
 *
 * @param detail - The session.
 * @returns Its tree, or a workspace error code every route answers with.
 */
function workspaceOf(detail: SessionDetail): SessionWorkspace | WorkspaceErrorCode {
  if (detail.id === workerBySlug('santa-badge').summary.id) return 'timeout';
  if (detail.projectId === null) return { root: EMPTY, repository: false };
  return { root: CCTF2, repository: true };
}

/**
 * Finds a node by workspace path.
 *
 * @param root - Tree root.
 * @param path - Workspace path (`''` for the root).
 * @returns The node, or undefined.
 */
function nodeAt(root: DirectoryNode, path: string): TreeNode | undefined {
  let node: TreeNode = root;
  for (const segment of path === '' ? [] : path.split('/')) {
    if (node.kind !== 'directory') return undefined;
    const child: TreeNode | undefined = node.children[segment];
    if (child === undefined) return undefined;
    node = child;
  }
  return node;
}

/**
 * Size of a file node in bytes.
 *
 * @param node - The file.
 * @returns Its size.
 */
function sizeOf(node: FileNode): number {
  return node.size ?? new TextEncoder().encode(node.text ?? '').length;
}

/**
 * The listing of a directory, sorted like the runner: directories first,
 * then by name in UTF-16 order.
 *
 * @param detail - The session.
 * @param path - Directory path.
 * @returns The listing, or undefined when there is no such directory (or the runner fails).
 */
export function workspaceListing(
  detail: SessionDetail,
  path: string,
): WorkspaceListing | undefined {
  const workspace = workspaceOf(detail);
  if (typeof workspace === 'string') return undefined;
  const node = nodeAt(workspace.root, path);
  if (node?.kind !== 'directory') return undefined;
  const entries = Object.entries(node.children)
    .map(([name, child]) => ({
      name,
      type: child.kind,
      size: child.kind === 'file' ? sizeOf(child) : null,
      git: workspace.repository ? (child.git ?? 'clean') : null,
    }))
    .sort((a, b) =>
      a.type !== b.type
        ? a.type === 'directory'
          ? -1
          : 1
        : a.name < b.name
          ? -1
          : a.name > b.name
            ? 1
            : 0,
    );
  return WorkspaceListingSchema.parse({ path, entries, truncated: false });
}

/**
 * The preview of a file.
 *
 * @param detail - The session.
 * @param path - File path.
 * @returns The preview, or undefined when there is no such file.
 */
export function workspaceFile(detail: SessionDetail, path: string): WorkspaceFile | undefined {
  const workspace = workspaceOf(detail);
  if (typeof workspace === 'string') return undefined;
  const node = nodeAt(workspace.root, path);
  if (node?.kind !== 'file') return undefined;
  const size = sizeOf(node);
  return WorkspaceFileSchema.parse({
    path,
    size,
    kind: node.text === undefined ? 'binary' : 'text',
    content: node.text ?? null,
    truncated: node.text !== undefined && size > new TextEncoder().encode(node.text).length,
    git: workspace.repository ? (node.git ?? 'clean') : null,
  });
}

/**
 * Counts the changed files of a tree by git state.
 *
 * @param node - Directory.
 * @returns Modified and new files.
 */
function countChanges(node: DirectoryNode): { modified: number; new: number } {
  const counts = { modified: 0, new: 0 };
  for (const child of Object.values(node.children)) {
    if (child.kind === 'directory') {
      const below = countChanges(child);
      counts.modified += below.modified;
      counts.new += below.new;
    } else if (child.git === 'modified') counts.modified += 1;
    else if (child.git === 'new') counts.new += 1;
  }
  return counts;
}

/**
 * The git summary of a session's workspace: its branch, three commits ahead
 * of the upstream, and the tree's changes.
 *
 * @param detail - The session.
 * @returns The summary, or undefined when the runner fails.
 */
export function workspaceGitSummary(detail: SessionDetail): WorkspaceGitSummary | undefined {
  const workspace = workspaceOf(detail);
  if (typeof workspace === 'string') return undefined;
  if (!workspace.repository) {
    return WorkspaceGitSummarySchema.parse({
      isRepository: false,
      branch: null,
      headCommit: null,
      upstream: null,
      ahead: null,
      behind: null,
      changes: { modified: 0, new: 0, deleted: 0, conflicted: 0 },
      changedFiles: 0,
    });
  }
  const { modified, new: added } = countChanges(workspace.root);
  return WorkspaceGitSummarySchema.parse({
    isRepository: true,
    branch: detail.branch ?? 'main',
    headCommit: '4f1c2ab9d3e5f7081a2b3c4d5e6f708192a3b4c5',
    upstream: detail.branch === null ? 'origin/main' : `origin/${detail.branch}`,
    ahead: 3,
    behind: 0,
    changes: { modified, new: added, deleted: 0, conflicted: 0 },
    changedFiles: modified + added,
  });
}

/** Reason phrases of the workspace error statuses. */
const REASONS: Record<number, string> = {
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

/** Messages of the workspace errors, as the server and runner word them. */
const MESSAGES: Record<WorkspaceErrorCode, string> = {
  invalid_request: 'Invalid workspace directory path',
  not_found: 'Workspace entry not found',
  not_a_directory: 'Workspace entry is not a directory',
  not_a_file: 'Workspace entry is not a regular file',
  outside_workspace: 'Path leads outside the readable workspace',
  workspace_unavailable: 'Session workspace is unavailable',
  unsupported: 'Runner does not support workspace requests',
  runner_unavailable: 'No connected runner for this session',
  timeout: 'Runner did not answer the workspace request in time',
  busy: 'Too many workspace requests in progress',
  internal: 'Workspace request could not be completed',
};

/**
 * A workspace route's error answer (`WorkspaceApiError`).
 *
 * @param code - Error code.
 * @returns The response, with the code's HTTP status.
 */
export function workspaceError(code: WorkspaceErrorCode): MockResponse {
  const status = WORKSPACE_ERROR_HTTP_STATUS[code];
  const body = WorkspaceApiErrorSchema.parse({
    statusCode: status,
    error: REASONS[status] ?? 'Error',
    message: MESSAGES[code],
    code,
  });
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

/**
 * Answers `GET /api/sessions/:id/workspace/{tree,file,git}` like the server.
 *
 * @param detail - The session.
 * @param route - `tree`, `file` or `git`.
 * @param searchParams - Query (`path`).
 * @returns The response.
 */
export function workspaceResponse(
  detail: SessionDetail,
  route: string,
  searchParams: URLSearchParams,
): MockResponse {
  const workspace = workspaceOf(detail);
  if (typeof workspace === 'string') return workspaceError(workspace);
  const json = (value: unknown): MockResponse => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(value),
  });
  const path = searchParams.get('path') ?? '';
  if (route === 'git') {
    const summary = workspaceGitSummary(detail);
    return summary === undefined ? workspaceError('internal') : json(summary);
  }
  if (!isWorkspacePath(path)) return workspaceError('invalid_request');
  const node = nodeAt(workspace.root, path);
  if (route === 'tree') {
    if (node === undefined) return workspaceError('not_found');
    const listing = workspaceListing(detail, path);
    return listing === undefined ? workspaceError('not_a_directory') : json(listing);
  }
  if (route === 'file') {
    if (path === '') return workspaceError('invalid_request');
    if (node === undefined) return workspaceError('not_found');
    const file = workspaceFile(detail, path);
    return file === undefined ? workspaceError('not_a_file') : json(file);
  }
  return workspaceError('invalid_request');
}
