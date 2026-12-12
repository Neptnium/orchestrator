// @vitest-environment jsdom
import type {
  EventPayload,
  EventPayloadInput,
  PlanEntryStatus,
  SessionEvent,
  SessionEventType,
} from '@app/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, click, render } from '../../../../test/dom';
import { makeEvent } from '../../../../test/fixtures';
import { ChatTimeline } from './ChatTimeline';
import { buildTimeline } from './fold';

/*
 * A turn that ends while its plan has a step `in_progress`. The plan is what
 * the agent last sent (docs/protocol.md, "Plan card"), and nothing updates it
 * after its turn, so the chat must not draw that step as still running. The
 * log replays the browser smoke test's cancel probe on the fake driver
 * (seq 151 to 176): the second plan update leaves "Check shell commands" in
 * progress, the agent asks to run a command, the user cancels, the request is
 * resolved with the turn, and `turn.completed` says `cancelled`.
 */

afterEach(() => {
  cleanup();
});

const SESSION_ID = '00000002-0000-4000-8000-000000000001';
const SANDBOX_ID = '00000003-0000-4000-8000-000000000001';
const COMMAND_ID = '00000004-0000-4000-8000-000000000001';
const TURN = 'turn-273420fd-4407-47e0-9f0e-fa4f25df88a2';

/** Stop reasons of `turn.completed`. */
type StopReason = EventPayload<'turn.completed'>['stopReason'];

/** Builds a log with consecutive seqs. */
class Log {
  /** The events, seq 1 upwards. */
  readonly events: SessionEvent[] = [];

  /**
   * Appends an event.
   *
   * @param type - Event type.
   * @param payload - Payload input.
   * @returns The log.
   */
  add<T extends SessionEventType>(type: T, payload: EventPayloadInput<T>): this {
    this.events.push(makeEvent(this.events.length + 1, type, payload));
    return this;
  }
}

/**
 * The probe's plan update.
 *
 * @param first - Status of "List the workspace".
 * @param second - Status of "Check shell commands".
 * @returns The payload.
 */
function plan(first: PlanEntryStatus, second: PlanEntryStatus) {
  return {
    turnId: TURN,
    planId: 'plan',
    entries: [
      { content: 'List the workspace', status: first, priority: null },
      { content: 'Check shell commands', status: second, priority: null },
    ],
    explanation: null,
  };
}

/**
 * The probe up to the permission request: the turn still runs, its plan at
 * 1/2 with "Check shell commands" in progress.
 *
 * @returns The log.
 */
function running(): Log {
  return new Log()
    .add('session.created', { name: 'smoke', repoUrl: null, driver: 'fake', sandboxId: SANDBOX_ID })
    .add('session.ready', { workdir: '/workspace', driver: 'fake', runnerVersion: '0.1.0' })
    .add('user.message', { commandId: COMMAND_ID, text: 'Cancel this turn' })
    .add('turn.started', { turnId: TURN, commandId: COMMAND_ID })
    .add('plan.updated', plan('in_progress', 'pending'))
    .add('assistant.delta', {
      turnId: TURN,
      messageId: 'm-1',
      text: 'I will list the workspace first.',
    })
    .add('tool.call', {
      turnId: TURN,
      toolCallId: 'c-1',
      name: 'list_files',
      title: 'Inspect the workspace',
      kind: 'read',
      input: { path: '.' },
    })
    .add('tool.updated', { turnId: TURN, toolCallId: 'c-1', title: 'List files in the workspace' })
    .add('tool.result', {
      turnId: TURN,
      toolCallId: 'c-1',
      status: 'completed',
      output: 'README.md\n',
    })
    .add('plan.updated', plan('completed', 'in_progress'))
    .add('assistant.delta', {
      turnId: TURN,
      messageId: 'm-2',
      text: 'The workspace looks fine. To check that commands work in the sandbox, I would like to run a harmless shell command.',
    })
    .add('tool.call', {
      turnId: TURN,
      toolCallId: 'c-2',
      name: 'run_command',
      title: 'Run `echo hello`',
      kind: 'execute',
      input: { command: 'echo hello' },
      command: 'echo hello',
    })
    .add('permission.requested', {
      turnId: TURN,
      requestId: 'p-1',
      toolCallId: 'c-2',
      title: 'Run `echo hello`',
      description: null,
      options: [
        { optionId: 'allow', label: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
      ],
    });
}

/**
 * The probe to its end: the request resolved with the turn, then the turn's
 * end with a stop reason.
 *
 * @param stopReason - How the turn ended (`cancelled` in the probe).
 * @returns The log.
 */
function ended(stopReason: StopReason): Log {
  return running()
    .add('permission.resolved', {
      turnId: TURN,
      requestId: 'p-1',
      decision: 'deny',
      optionId: null,
      source: 'cancelled',
    })
    .add('turn.completed', { turnId: TURN, stopReason, usage: null });
}

/**
 * Renders the chat of a log, with the status it folds to.
 *
 * @param events - The log.
 */
function chat(events: readonly SessionEvent[]): void {
  const timeline = buildTimeline(events);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatTimeline
        sessionId={SESSION_ID}
        timeline={timeline}
        queued={[]}
        status={timeline.status}
      />
    </QueryClientProvider>,
  );
}

/**
 * The plan card.
 *
 * @returns Its section.
 */
function planCard(): HTMLElement {
  const found = document.querySelector<HTMLElement>('section[aria-label="Plan"]');
  if (found === null) throw new Error('No plan card');
  return found;
}

/**
 * The plan's steps as a screen reader reads them.
 *
 * @returns One text per step.
 */
function stepTexts(): string[] {
  return Array.from(planCard().querySelectorAll('li')).map((li) => li.textContent);
}

/**
 * The thinking indicator of a running turn ("Thinking", or "Waiting for your
 * answer"), if drawn.
 *
 * @returns Its live region, or undefined.
 */
function thinking(): Element | undefined {
  return Array.from(document.querySelectorAll('[role="status"]')).find((region) =>
    /Thinking|Waiting for your answer/.test(region.textContent),
  );
}

/**
 * Finds the button whose text contains a string.
 *
 * @param text - Part of its text.
 * @returns The button.
 */
function buttonWith(text: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find((candidate) =>
    candidate.textContent.includes(text),
  );
  if (found === undefined) throw new Error(`No button with "${text}"`);
  return found;
}

describe('a plan step of a running turn', () => {
  it('keeps the spinner and the current step', () => {
    chat(running().events);
    const card = planCard();
    expect(stepTexts()).toEqual(['Done: List the workspace', 'In progress: Check shell commands']);
    expect(card.querySelector('[aria-current="step"]')?.textContent).toBe(
      'In progress: Check shell commands',
    );
    expect(card.querySelectorAll('.spin')).toHaveLength(1);
    expect(thinking()?.textContent).toBe('Waiting for your answer');
  });
});

describe('a plan step of an ended turn', () => {
  it('is drawn as not finished after the user cancels (the smoke test probe)', () => {
    const { events } = ended('cancelled');
    expect(buildTimeline(events).status).toBe('ready');
    chat(events);
    const card = planCard();
    expect(card.querySelectorAll('.spin')).toHaveLength(0);
    expect(card.querySelector('[aria-current]')).toBeNull();
    // The pending look: the dashed circle.
    const current = card.querySelectorAll('li')[1];
    expect(current?.querySelector('circle[stroke-dasharray]')).not.toBeNull();
  });

  it.each<StopReason>(['cancelled', 'error', 'max_tokens', 'refusal', 'end_turn'])(
    'loses its spinner and its current step when the turn ends with %s',
    (stopReason) => {
      chat(ended(stopReason).events);
      const card = planCard();
      expect(card.querySelectorAll('.spin')).toHaveLength(0);
      expect(card.querySelector('[aria-current]')).toBeNull();
      expect(stepTexts()).toEqual([
        'Done: List the workspace',
        'Not finished: Check shell commands',
      ]);
    },
  );

  it('is drawn as not finished when the session ends during the turn', () => {
    chat(
      running().add('session.crashed', {
        reason: 'container_exited',
        exitCode: 1,
        oomKilled: false,
        message: 'gone',
      }).events,
    );
    const card = planCard();
    expect(card.querySelectorAll('.spin')).toHaveLength(0);
    expect(card.querySelector('[aria-current]')).toBeNull();
    expect(stepTexts()[1]).toBe('Not finished: Check shell commands');
  });

  it('names the card and its steps without "in progress", keeping the count', () => {
    chat(ended('cancelled').events);
    const header = buttonWith('Plan');
    // The protocol's count (planProgress): one step completed out of two.
    expect(header.textContent).toBe('Plan, 1/2 done');
    // Steps remain, so the card stays open.
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(planCard().textContent).not.toContain('In progress');
    expect(stepTexts()).toEqual(['Done: List the workspace', 'Not finished: Check shell commands']);
  });
});

describe('the rest of an ended turn', () => {
  it('shows nothing still working once the user cancelled', () => {
    chat(ended('cancelled').events);
    // No thinking indicator, no spinner, no current step anywhere in the chat.
    expect(thinking()).toBeUndefined();
    expect(document.querySelectorAll('.spin')).toHaveLength(0);
    expect(document.querySelector('[aria-current]')).toBeNull();

    // Opened, the turn's steps are cut short, not running.
    const head = buttonWith('Worked for');
    expect(head.textContent).toContain('cancelled');
    click(head);
    expect(document.querySelectorAll('.spin')).toHaveLength(0);
    expect(document.body.textContent).toContain('Ran echo hello· no result');
    expect(document.body.textContent).toContain('Cancelled with the turn');
  });
});
