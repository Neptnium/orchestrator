import { parseArgs, stripVTControlCharacters } from 'node:util';
import { ApiClient, ApiClientError, ApiHttpError } from '@app/api-client';
import {
  AgentDriverIdSchema,
  APP_SLUG,
  sessionDisplayTitle,
  type SessionEvent,
  type SessionSummary,
} from '@app/protocol';
import manifest from '../package.json' with { type: 'json' };
import { checkout } from './checkout.js';
import { clearCredentials, readCredentials, saveCredentials } from './config.js';

const { version } = manifest;

const options = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  organization: { type: 'string' },
  project: { type: 'string' },
  archived: { type: 'boolean' },
  repo: { type: 'string' },
  driver: { type: 'string' },
  title: { type: 'string' },
  follow: { type: 'boolean' },
  after: { type: 'string' },
  option: { type: 'string' },
  remote: { type: 'string' },
} as const;

const commands = {
  login: { usage: 'login [URL]', count: 1, min: 0, flags: [] },
  logout: { usage: 'logout', count: 0, flags: [] },
  whoami: { usage: 'whoami', count: 0, flags: [] },
  'projects list': {
    usage: 'projects list [--organization ID]',
    count: 0,
    flags: ['organization'],
  },
  'sessions list': {
    usage: 'sessions list [--project ID|none] [--organization ID] [--archived]',
    count: 0,
    flags: ['project', 'organization', 'archived'],
  },
  'sessions create': {
    usage: 'sessions create NAME [--project ID] [--repo URL] [--driver DRIVER] [--title TITLE]',
    count: 1,
    flags: ['project', 'repo', 'driver', 'title'],
  },
  'sessions show': { usage: 'sessions show ID', count: 1, flags: [] },
  'sessions send': { usage: 'sessions send ID TEXT', count: 2, flags: [] },
  'sessions stop': { usage: 'sessions stop ID', count: 1, flags: [] },
  'sessions logs': {
    usage: 'sessions logs ID [--follow] [--after SEQ]',
    count: 1,
    flags: ['follow', 'after'],
  },
  'sessions approve': {
    usage: 'sessions approve ID REQUEST_ID [--option OPTION_ID]',
    count: 2,
    flags: ['option'],
  },
  'sessions deny': {
    usage: 'sessions deny ID REQUEST_ID [--option OPTION_ID]',
    count: 2,
    flags: ['option'],
  },
  'sessions checkout': {
    usage: 'sessions checkout ID [--remote NAME]',
    count: 1,
    flags: ['remote'],
  },
  version: { usage: 'version', count: 0, flags: [] },
} satisfies Record<
  string,
  { usage: string; count: number; min?: number; flags: (keyof typeof options)[] }
>;

const help = [
  `Usage: ${APP_SLUG} COMMAND [--json]`,
  '',
  ...Object.values(commands).map(({ usage }) => `  ${usage}`),
  '',
  'Login reads the token from ORCH_TOKEN or standard input.',
].join('\n');

class UsageError extends Error {}

function knownCommand(command: string): command is keyof typeof commands {
  return Object.hasOwn(commands, command);
}

function argumentsFor(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch {
    // The parser error may contain a pasted token or an entire argument.
    throw new UsageError(`Invalid command arguments. Run ${APP_SLUG} --help for usage.`);
  }
  const [group = '', verb = '', ...rest] = parsed.positionals;
  const grouped = group === 'projects' || group === 'sessions';
  const command = grouped ? `${group} ${verb}` : group;
  const positionals = grouped ? rest : parsed.positionals.slice(1);
  if (parsed.values.help || (command === '' && args.length === 0)) {
    return { ...parsed, command: null, positionals };
  }
  if (!knownCommand(command))
    throw new UsageError(`Unknown command. Run ${APP_SLUG} --help for usage.`);
  const spec = commands[command];
  const minimum = 'min' in spec ? spec.min : spec.count;
  const allowed = new Set<string>(['json', ...spec.flags]);
  if (
    positionals.length < minimum ||
    positionals.length > spec.count ||
    Object.keys(parsed.values).some((name) => !allowed.has(name))
  ) {
    throw new UsageError(`Usage: ${APP_SLUG} ${spec.usage} [--json]`);
  }
  return { ...parsed, command, positionals };
}

function sessionLine(session: SessionSummary): string {
  return [session.id, session.status, sessionDisplayTitle(session), session.branch]
    .filter((value) => value !== null)
    .join('  ');
}

function eventLine(event: SessionEvent): string {
  const prefix = `${event.seq.toString()}  ${event.type}`;
  switch (event.type) {
    case 'assistant.delta':
    case 'user.message':
      return `${prefix}  ${event.payload.text}`;
    case 'permission.requested':
      return `${prefix}  ${event.payload.requestId}  ${event.payload.title}`;
    default:
      return `${prefix}  ${JSON.stringify(event.payload)}`;
  }
}

function redactJson(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry: unknown) => redactJson(entry, redact));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]: [string, unknown]) => [
      redact(key),
      redactJson(entry, redact),
    ]),
  );
}

function terminalText(text: string): string {
  // Remove terminal controls from repository names, agent output and remote errors.
  return Array.from(stripVTControlCharacters(text))
    .filter((char) => {
      const code = char.charCodeAt(0);
      return char === '\n' || char === '\t' || (code >= 32 && (code < 127 || code >= 160));
    })
    .join('');
}

function errorResult(error: unknown): { exit: number; message: string; status?: number } {
  if (error instanceof ApiHttpError) {
    const status = error.status;
    if (status === 401)
      return { exit: 3, message: 'The token is invalid, expired or revoked.', status };
    if (status === 403)
      return {
        exit: 4,
        message: 'Access denied. Check the token scope and your permissions.',
        status,
      };
    if (status === 404)
      return { exit: 5, message: 'The requested resource was not found.', status };
    return { exit: 1, message: error.message, status };
  }
  const input =
    error instanceof UsageError || (error instanceof ApiClientError && error.kind === 'input');
  return {
    exit: input ? 2 : 1,
    message: error instanceof Error ? error.message : 'The command failed.',
  };
}

/** Standard streams, environment and working directory used by a CLI invocation. */
export interface CliContext {
  env: NodeJS.ProcessEnv;
  cwd: string;
  readToken: () => Promise<string>;
  writeOut: (text: string) => Promise<void>;
  writeError: (text: string) => Promise<void>;
  signal?: AbortSignal;
}

/**
 * Runs a CLI command and writes its result or a sanitized error.
 * @param args - Command arguments excluding the executable.
 * @param context - CLI input, output and environment.
 * @returns The documented process exit code.
 */
export async function runCli(args: string[], context: CliContext): Promise<number> {
  const { env, signal, writeOut, writeError } = context;
  let json = args
    .slice(0, args.includes('--') ? args.indexOf('--') : args.length)
    .includes('--json');
  let token = env.ORCH_TOKEN;
  const redact = (text: string) => (token ? text.replaceAll(token, '[redacted]') : text);
  const output = (value: unknown, text: string) =>
    writeOut(`${json ? JSON.stringify(redactJson(value, redact)) : redact(terminalText(text))}\n`);

  try {
    const {
      command,
      values,
      positionals: [first = '', second = ''],
    } = argumentsFor(args);
    json = values.json ?? false;
    if (command === null) {
      await output({ usage: help }, help);
      return 0;
    }
    if (command === 'version') {
      await output({ version }, version);
      return 0;
    }
    if (command === 'logout') {
      await clearCredentials(env);
      await output({ loggedOut: true }, 'Removed saved credentials.');
      return 0;
    }
    if (command === 'login') {
      const url = first || env.ORCH_URL;
      if (!url) throw new UsageError('Provide the server URL as an argument or set ORCH_URL.');
      const environmentToken =
        env.ORCH_URL === undefined || env.ORCH_URL === url ? env.ORCH_TOKEN : undefined;
      token = environmentToken ?? (await context.readToken());
      const me = await new ApiClient({ url, token }).whoami(signal);
      await saveCredentials(env, { url, token });
      await output(me, me.email);
      return 0;
    }
    const credentials = await readCredentials(env);
    token = credentials.token;
    if (!credentials.url || !token) {
      const message = `Run ${APP_SLUG} login or set ORCH_URL and ORCH_TOKEN.`;
      await writeError(`${json ? JSON.stringify({ error: redact(message) }) : redact(message)}\n`);
      return 3;
    }
    const client = new ApiClient({ url: credentials.url, token });
    switch (command) {
      case 'whoami': {
        const me = await client.whoami(signal);
        await output(me, me.email);
        break;
      }
      case 'projects list': {
        const projects = await client.listProjects({ organizationId: values.organization }, signal);
        await output(
          projects,
          projects.map(({ id, name }) => `${id}  ${name}`).join('\n') || 'No projects.',
        );
        break;
      }
      case 'sessions list': {
        const sessions = await client.listSessions(
          {
            organizationId: values.organization,
            projectId: values.project,
            archived: values.archived ? 'true' : undefined,
          },
          signal,
        );
        await output(sessions, sessions.map(sessionLine).join('\n') || 'No sessions.');
        break;
      }
      case 'sessions create': {
        const driver = AgentDriverIdSchema.safeParse(values.driver);
        if (values.driver !== undefined && !driver.success)
          throw new UsageError('Unknown session driver.');
        const session = await client.createSession(
          {
            name: first,
            projectId: values.project,
            repoUrl: values.repo,
            title: values.title,
            driver: driver.data,
          },
          signal,
        );
        await output(session, sessionLine(session));
        break;
      }
      case 'sessions show': {
        const session = await client.getSession(first, signal);
        await output(session, sessionLine(session));
        break;
      }
      case 'sessions send': {
        const result = await client.sendPrompt(first, { text: second }, signal);
        await output(result, `Queued ${result.commandId}`);
        break;
      }
      case 'sessions stop': {
        const session = await client.stopSession(first, signal);
        await output(session, sessionLine(session));
        break;
      }
      case 'sessions logs': {
        const after = Number(values.after ?? 0);
        if (
          (values.after !== undefined && !/^\d+$/.test(values.after)) ||
          !Number.isSafeInteger(after)
        ) {
          throw new UsageError('The starting sequence must be a nonnegative integer.');
        }
        if (values.follow) {
          for await (const frame of client.streamSession(first, { after, signal })) {
            if (frame.type === 'session-event') await output(frame.data, eventLine(frame.data));
          }
        } else {
          let cursor = after;
          for (;;) {
            const page = await client.listEvents(first, { after: cursor, signal });
            for (const event of page.events) await output(event, eventLine(event));
            if (!page.hasMore) break;
            if (page.nextAfter <= cursor)
              throw new ApiClientError('response', 'The event history cursor did not advance.');
            cursor = page.nextAfter;
          }
        }
        break;
      }
      case 'sessions approve':
      case 'sessions deny': {
        const result = await client.answerPermission(
          first,
          second,
          {
            decision: command === 'sessions approve' ? 'allow' : 'deny',
            optionId: values.option,
          },
          signal,
        );
        await output(result, `Queued ${result.commandId}`);
        break;
      }
      case 'sessions checkout': {
        const session = await client.getSession(first, signal);
        const result = await checkout(session, values.remote ?? 'origin', context.cwd, env, signal);
        await output(result, `Checked out ${result.branch} from ${result.remote}.`);
        break;
      }
    }
    return 0;
  } catch (error) {
    if (signal?.aborted) return 130;
    const { exit, message, status } = errorResult(error);
    const safe = redact(json ? message : terminalText(message));
    await writeError(`${json ? JSON.stringify({ error: safe, status }) : safe}\n`);
    return exit;
  }
}
