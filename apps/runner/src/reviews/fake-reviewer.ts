import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { TurnContext, TurnResult } from '../drivers/agent-driver.js';
import { errorMessage } from '../log.js';
import { withoutSecrets } from '../secrets.js';
import { SUBMIT_REVIEW_TOOL_NAME } from '../tools/tool-protocol.js';

const execFileAsync = promisify(execFile);

/** Text that makes the fake reviewer end its review turn without submitting. */
export const FAKE_REVIEW_SKIP_MARKER = '[fake:no-submit]';

/** Most characters of the read file the fake reviewer reports. */
const MAX_READ_OUTPUT = 2000;

/** Where the fake reviewer works and how its commands run. */
export interface FakeReviewerContext {
  /** The reviewer's clone. */
  workdir: string;
  /** Variables its commands get (the runner's tools on `PATH`). */
  env: Readonly<Record<string, string>>;
  /** Delay multiplier of the fake driver. */
  speed: number;
}

/**
 * The fake driver's review turn (a prompt whose source is `review_request`),
 * for tests and the e2e: reads a file of the reviewed commit (`README.md`
 * when there is one), then submits `changes_requested` with two comments on
 * it (a blocking one on line 1, a nit on the whole file) through the real
 * `submit_review` command, each step as a tool call. With
 * {@link FAKE_REVIEW_SKIP_MARKER} in the prompt it ends after reading,
 * without submitting.
 *
 * @param turn - The review turn.
 * @param ctx - Clone, environment and speed.
 * @returns `end_turn`.
 * @throws AbortError when the turn is cancelled.
 */
export async function runFakeReview(
  turn: TurnContext,
  ctx: FakeReviewerContext,
): Promise<TurnResult> {
  const { turnId, signal } = turn;
  const say = (index: number, text: string): void => {
    turn.emit({
      type: 'assistant.delta',
      payload: { turnId, messageId: `${turnId}-r${String(index)}`, text },
    });
  };
  const env = { ...withoutSecrets(process.env), ...ctx.env };
  say(1, 'I will read the change, then submit my review.');

  const file = await pickFile(ctx.workdir, env, signal);
  const readId = `${turnId}-review-read`;
  await sleep(100 * ctx.speed, undefined, { signal });
  turn.emit({
    type: 'tool.call',
    payload: {
      turnId,
      toolCallId: readId,
      name: 'read_file',
      title: `Read ${file ?? 'the change'}`,
      kind: 'read',
      input: { path: file },
    },
  });
  const content =
    file === null
      ? '(no file)'
      : await readFile(join(ctx.workdir, file), 'utf8').catch(errorMessage);
  turn.emit({
    type: 'tool.result',
    payload: {
      turnId,
      toolCallId: readId,
      status: 'completed',
      output: content.slice(0, MAX_READ_OUTPUT),
    },
  });
  if (turn.text.includes(FAKE_REVIEW_SKIP_MARKER)) {
    say(2, 'I am ending this turn without submitting a review.');
    return { stopReason: 'end_turn', usage: null };
  }

  const review = {
    verdict: 'changes_requested',
    summary: `Scripted review of ${turn.source?.kind === 'review_request' ? turn.source.headCommit : 'the change'}.`,
    comments:
      file === null
        ? []
        : [
            {
              path: file,
              line: 1,
              severity: 'blocking',
              body: 'The first line needs a fix (scripted review).',
            },
            {
              path: file,
              line: null,
              severity: 'nit',
              body: 'A nit on the whole file (scripted review).',
            },
          ],
  };
  const documentPath = join(tmpdir(), `review-${randomUUID()}.json`);
  const submitId = `${turnId}-review-submit`;
  const command = `${SUBMIT_REVIEW_TOOL_NAME} --file review.json`;
  turn.emit({
    type: 'tool.call',
    payload: {
      turnId,
      toolCallId: submitId,
      name: 'run_command',
      title: 'Submit the review',
      kind: 'execute',
      input: { command },
      command,
    },
  });
  let exitCode = 0;
  let output: string;
  try {
    await writeFile(documentPath, JSON.stringify(review));
    const result = await execFileAsync(SUBMIT_REVIEW_TOOL_NAME, ['--file', documentPath], {
      cwd: ctx.workdir,
      env,
      signal,
      timeout: 120_000,
    });
    output = `${result.stdout}${result.stderr}`;
  } catch (error) {
    signal.throwIfAborted();
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    exitCode = typeof failure.code === 'number' ? failure.code : 1;
    const text = (value: unknown): string => (typeof value === 'string' ? value : '');
    output = `${text(failure.stdout)}${text(failure.stderr)}` || errorMessage(error);
  } finally {
    await rm(documentPath, { force: true });
  }
  turn.emit({
    type: 'tool.result',
    payload: {
      turnId,
      toolCallId: submitId,
      status: exitCode === 0 ? 'completed' : 'failed',
      output,
      exitCode,
    },
  });
  say(3, exitCode === 0 ? 'My review is submitted.' : 'I could not submit my review.');
  return { stopReason: 'end_turn', usage: null };
}

/**
 * Picks the file the fake reviewer reads: `README.md` when the checkout has
 * one, else the first tracked file.
 *
 * @param workdir - The clone.
 * @param env - Environment of git.
 * @param signal - Aborts git.
 * @returns A path relative to the clone, or null when nothing is tracked.
 */
async function pickFile(
  workdir: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z'], {
      cwd: workdir,
      env,
      signal,
      timeout: 30_000,
    });
    const files = stdout.split('\0').filter((name) => name !== '');
    return files.includes('README.md') ? 'README.md' : (files[0] ?? null);
  } catch {
    signal.throwIfAborted();
    return null;
  }
}
