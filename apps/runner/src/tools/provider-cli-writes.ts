import { MERGE_TOOL_NAME } from '@app/protocol';
import type { ProviderCli } from './provider-cli.js';
import { PULL_REQUEST_TOOL_NAME } from './tool-protocol.js';

/**
 * What the CLI wrapper does with one command.
 *
 * - `pass`: runs the CLI with the session's read credential.
 * - `refuse`: prints `message` and fails; nothing reaches the host.
 * - `create`: opens the session's pull request through the app's flow, the
 *   request `orch-pr` sends.
 * - `edit`: changes the session's own pull request through the app's flow.
 */
export type CliCommand =
  | { kind: 'pass' }
  | { kind: 'refuse'; message: string }
  | {
      kind: 'create';
      title: string;
      /** The description, or the file to read it from (`-` for standard input). */
      body: { text: string } | { file: string };
      draft: boolean;
    }
  | {
      kind: 'edit';
      /** The pull request the command names; absent: the session's own. */
      number?: number;
      /** The URL the command named it by, checked by the server against the session's own. */
      url?: string;
      /** The repository `--repo` / `-R` named, checked by the server against the session's own. */
      repository?: string;
      title?: string;
      body?: { text: string } | { file: string };
      draft?: boolean;
    };

/** How one option of a mapped command is read. */
interface OptionSpec {
  /** Field it sets. */
  key: 'title' | 'body' | 'bodyFile' | 'draft' | 'ready' | 'undo' | 'repository' | 'ignore';
  /** Whether it takes a value. */
  value: boolean;
}

type Spec = Readonly<Record<string, OptionSpec>>;

const title: OptionSpec = { key: 'title', value: true };
const body: OptionSpec = { key: 'body', value: true };
const bodyFile: OptionSpec = { key: 'bodyFile', value: true };
const draft: OptionSpec = { key: 'draft', value: false };
const ignore: OptionSpec = { key: 'ignore', value: false };
const repository: OptionSpec = { key: 'repository', value: true };

/** The options each mapped command honours; any other is refused by name. */
const SPECS = {
  'gh pr create': {
    '--title': title,
    '-t': title,
    '--body': body,
    '-b': body,
    '--body-file': bodyFile,
    '-F': bodyFile,
    '--draft': draft,
    '-d': draft,
  },
  'gh pr edit': {
    '--repo': repository,
    '-R': repository,
    '--title': title,
    '-t': title,
    '--body': body,
    '-b': body,
    '--body-file': bodyFile,
    '-F': bodyFile,
  },
  'gh pr ready': {
    '--undo': { key: 'undo', value: false },
    '--repo': repository,
    '-R': repository,
  },
  'glab mr create': {
    '--title': title,
    '-t': title,
    '--description': body,
    '-d': body,
    '--draft': draft,
    '--wip': draft,
    '--yes': ignore,
    '-y': ignore,
    '--no-editor': ignore,
  },
  'glab mr update': {
    '--repo': repository,
    '-R': repository,
    '--title': title,
    '-t': title,
    '--description': body,
    '-d': body,
    '--draft': draft,
    '--wip': draft,
    '--ready': { key: 'ready', value: false },
    '-r': { key: 'ready', value: false },
    '--yes': ignore,
    '-y': ignore,
  },
} as const satisfies Record<string, Spec>;

/** Subcommands that change something on the host, by command group. */
const WRITES: Record<ProviderCli, Readonly<Record<string, readonly string[]>>> = {
  gh: {
    pr: ['close', 'reopen', 'comment', 'review', 'lock', 'unlock', 'update-branch', 'revert'],
    issue: [
      'create',
      'close',
      'reopen',
      'edit',
      'comment',
      'delete',
      'transfer',
      'pin',
      'unpin',
      'lock',
      'unlock',
      'develop',
    ],
    repo: ['create', 'delete', 'edit', 'fork', 'rename', 'archive', 'unarchive', 'sync'],
    label: ['create', 'edit', 'delete', 'clone'],
    release: ['create', 'delete', 'edit', 'upload', 'delete-asset'],
    workflow: ['run', 'enable', 'disable'],
    run: ['cancel', 'rerun', 'delete'],
    secret: ['set', 'delete'],
    variable: ['set', 'delete'],
    gist: ['create', 'edit', 'delete', 'rename'],
    cache: ['delete'],
  },
  glab: {
    mr: [
      'close',
      'reopen',
      'approve',
      'revoke',
      'note',
      'delete',
      'rebase',
      'subscribe',
      'unsubscribe',
      'todo',
    ],
    issue: ['create', 'close', 'reopen', 'update', 'note', 'delete', 'subscribe', 'unsubscribe'],
    repo: ['create', 'delete', 'fork', 'archive', 'transfer', 'update'],
    label: ['create', 'edit', 'delete'],
    release: ['create', 'delete', 'upload', 'update'],
    ci: ['run', 'retry', 'cancel', 'delete', 'trigger', 'run-trig'],
    variable: ['set', 'update', 'delete'],
    schedule: ['create', 'delete', 'run', 'update'],
    snippet: ['create'],
  },
};

const LEADING_VALUE = new Set(['--repo', '-R', '--host', '--hostname']);

/**
 * The command words (group and subcommand) and where the subcommand's own
 * arguments start, after any leading `--repo` / `-R`.
 * @param args - CLI arguments.
 * @returns The words and the index of the first argument after them.
 */
function commandWords(args: readonly string[]): { words: string[]; rest: number } {
  const words: string[] = [];
  let index = 0;
  while (index < args.length && words.length < 2) {
    const arg = args[index] ?? '';
    if (arg === '--') break;
    if (LEADING_VALUE.has(arg)) index += 2;
    else if (arg.startsWith('-')) index += 1;
    else {
      words.push(arg);
      index += 1;
      // `api` has no subcommand: what follows are its own arguments.
      if (arg === 'api') break;
    }
  }
  return { words, rest: index };
}

/**
 * A pull request number from `123`, `#123` or a pull request URL.
 * @param value - What the command named.
 * @returns The number, or null.
 */
function pullRequestNumber(value: string): number | null {
  const match =
    /^#?(\d+)$/.exec(value) ?? /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(value);
  const number = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * Reads a mapped command's options; refuses any it cannot honour, by name.
 * @param command - The mapped command.
 * @param args - Its own arguments.
 * @returns The fields and positionals, or the refusal.
 */
function readOptions(
  command: keyof typeof SPECS,
  args: readonly string[],
):
  | { error: string }
  | {
      fields: Partial<Record<OptionSpec['key'], string | true>>;
      positionals: string[];
    } {
  const spec: Spec = SPECS[command];
  const fields: Partial<Record<OptionSpec['key'], string | true>> = {};
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    const [flag = arg, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const option = spec[flag];
    if (option === undefined) {
      return {
        error: `${command}: ${flag} is not available in a session. The app ${
          command.endsWith('create') ? 'opens' : 'changes'
        } the session's pull request with a title, a description and the draft state only${
          flag === '--repo' || flag === '-R'
            ? ', in the session’s project repository: leave --repo out'
            : flag === '--base' || flag === '-B' || flag === '--target-branch' || flag === '-b'
              ? ', against the project’s default branch'
              : ''
        }.`,
      };
    }
    if (option.value) {
      const value = inline ?? args[index + 1];
      if (value === undefined) return { error: `${command}: ${flag} needs a value.` };
      if (inline === undefined) index += 1;
      fields[option.key] = value;
    } else if (inline !== undefined) {
      return { error: `${command}: ${flag} takes no value.` };
    } else {
      fields[option.key] = true;
    }
  }
  return { fields, positionals };
}

function bodyOf(
  fields: Partial<Record<OptionSpec['key'], string | true>>,
): { text: string } | { file: string } | undefined {
  if (typeof fields.bodyFile === 'string') return { file: fields.bodyFile };
  if (typeof fields.body === 'string') return { text: fields.body };
  return undefined;
}

/**
 * Decides what the wrapper does with a CLI command: run it read-only, map it
 * onto the app's pull request flow, or refuse it with the reason.
 *
 * @remarks
 * The sandbox never holds a write token. Opening or editing the session's
 * pull request goes through the app (who may, the audit, the merge rules);
 * merging through `orch-merge`; any other write is refused here instead of
 * failing on the host with a permission error.
 *
 * @param cli - Provider CLI.
 * @param args - Its arguments.
 * @returns The decision.
 */
export function classifyCliCommand(cli: ProviderCli, args: readonly string[]): CliCommand {
  const { words, rest } = commandWords(args);
  const [group = '', sub = ''] = words;
  const own = args.slice(rest);
  const change = cli === 'gh' ? 'pr' : 'mr';
  if (group === change && sub === 'create') {
    const command = cli === 'gh' ? 'gh pr create' : 'glab mr create';
    if (args.slice(0, rest).some((arg) => LEADING_VALUE.has(arg) || arg.startsWith('--repo='))) {
      return {
        kind: 'refuse',
        message: `${command}: --repo is not available in a session. The app opens the session's pull request in the session’s project repository: leave --repo out.`,
      };
    }
    const read = readOptions(command, own);
    if ('error' in read) return { kind: 'refuse', message: read.error };
    if (read.positionals.length > 0) {
      return { kind: 'refuse', message: `${command}: unexpected argument ${read.positionals[0]}.` };
    }
    if (typeof read.fields.title !== 'string' || read.fields.title.trim() === '') {
      return {
        kind: 'refuse',
        message: `${command}: pass --title (and ${cli === 'gh' ? '--body or --body-file' : '--description'}): the app opens the pull request from them.`,
      };
    }
    if (typeof read.fields.body === 'string' && typeof read.fields.bodyFile === 'string') {
      return { kind: 'refuse', message: `${command}: pass --body or --body-file, not both.` };
    }
    return {
      kind: 'create',
      title: read.fields.title,
      body: bodyOf(read.fields) ?? { text: '' },
      draft: read.fields.draft === true,
    };
  }
  const edit =
    cli === 'gh'
      ? group === 'pr' && (sub === 'edit' || sub === 'ready')
        ? (`gh pr ${sub}` as const)
        : null
      : group === 'mr' && sub === 'update'
        ? ('glab mr update' as const)
        : null;
  if (edit !== null) {
    // A repository named before the subcommand goes to the server too.
    const leading = repoSelector(args.slice(0, rest));
    const read = readOptions(edit, own);
    if ('error' in read) return { kind: 'refuse', message: read.error };
    if (read.positionals.length > 1) {
      return { kind: 'refuse', message: `${edit}: unexpected argument ${read.positionals[1]}.` };
    }
    const named = read.positionals[0];
    const number = named === undefined ? undefined : pullRequestNumber(named);
    if (number === null) {
      return {
        kind: 'refuse',
        message: `${edit}: name the pull request by its number or URL, or leave it out for the session's own.`,
      };
    }
    const { fields } = read;
    const draft =
      edit === 'gh pr ready'
        ? fields.undo === true
        : fields.ready === true
          ? fields.draft === true
            ? null
            : false
          : fields.draft === true
            ? true
            : undefined;
    if (draft === null) {
      return { kind: 'refuse', message: `${edit}: pass --draft or --ready, not both.` };
    }
    if (typeof fields.body === 'string' && typeof fields.bodyFile === 'string') {
      return { kind: 'refuse', message: `${edit}: pass --body or --body-file, not both.` };
    }
    const description = bodyOf(fields);
    const changes = {
      ...(typeof fields.title === 'string' ? { title: fields.title } : {}),
      ...(description === undefined ? {} : { body: description }),
      ...(draft === undefined ? {} : { draft }),
    };
    if (Object.keys(changes).length === 0) {
      return {
        kind: 'refuse',
        message: `${edit}: nothing to change. The app changes the title, the description and the draft state of the session's pull request.`,
      };
    }
    const selected = typeof fields.repository === 'string' ? fields.repository : leading;
    return {
      kind: 'edit',
      ...(number === undefined ? {} : { number }),
      ...(named !== undefined && /^https?:\/\//.test(named) ? { url: named } : {}),
      ...(selected === undefined ? {} : { repository: selected }),
      ...changes,
    };
  }
  if (group === change && sub === 'merge') {
    return {
      kind: 'refuse',
      message: `${cli} ${group} merge: the session's credential is read-only. Merge with \`${MERGE_TOOL_NAME} --sha <head commit>\`: the app merges once the project's rules are met.`,
    };
  }
  if (group === 'api' && apiWrites(own)) {
    return {
      kind: 'refuse',
      message: `${cli} api: only GET requests run in a session; the session's credential is read-only.`,
    };
  }
  if ((WRITES[cli][group] ?? []).includes(sub)) {
    return {
      kind: 'refuse',
      message: `${cli} ${group} ${sub}: the session's credential is read-only, and the app does not offer this from a session.${
        group === change && sub !== 'merge'
          ? ` To open or change the session's pull request, use \`${cli} ${change} create\`, \`${cli === 'gh' ? 'gh pr edit' : 'glab mr update'}\` or \`${PULL_REQUEST_TOOL_NAME}\`.`
          : ''
      }`,
    };
  }
  return { kind: 'pass' };
}

/**
 * Whether a `gh api` / `glab api` call would write: another method, or a body.
 * @param args - The arguments after `api`.
 * @returns True for a write.
 */
function apiWrites(args: readonly string[]): boolean {
  let method: string | undefined;
  let fields = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    const [flag = arg, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    if (flag === '-X' || flag === '--method') {
      method = (inline ?? args[index + 1] ?? '').toUpperCase();
      if (inline === undefined) index += 1;
    } else if (arg.startsWith('-X') && arg.length > 2) {
      method = arg.slice(2).toUpperCase();
    } else if (['-f', '-F', '--field', '--raw-field', '--input'].includes(flag)) {
      fields = true;
      if (inline === undefined) index += 1;
    }
  }
  // With fields and no method, both CLIs send a POST.
  const effective = method ?? (fields ? 'POST' : 'GET');
  return effective !== 'GET' && effective !== 'HEAD';
}

/**
 * The value of a `--repo` / `-R` among arguments before the subcommand.
 * @param args - Those arguments.
 * @returns The value, or undefined.
 */
function repoSelector(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--repo' || arg === '-R') return args[index + 1];
    if (arg.startsWith('--repo=')) return arg.slice('--repo='.length);
  }
  return undefined;
}
