import { SecretRedactor } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { type TextDelta, TurnTextRedaction } from './turn-text.js';

const sample = 'fixture-value-for-stream-tests';

function capture() {
  const redactor = new SecretRedactor();
  redactor.add(sample);
  const events: TextDelta[] = [];
  return {
    stream: new TurnTextRedaction(redactor, (event) => events.push(event)),
    events,
    redactor,
  };
}

function delta(
  text: string,
  messageId = 'm1',
  type: TextDelta['type'] = 'assistant.delta',
): TextDelta {
  return { type, payload: { turnId: 'turn1', messageId, text } };
}

const splits = Array.from({ length: sample.length - 1 }, (_, index) => index + 1);

describe('turn text redaction', () => {
  it.each(splits)(
    'masks a secret split after character %i, including across events and message IDs',
    (split) => {
      const first = sample.slice(0, split);
      const last = sample.slice(split);
      const continuous = capture();
      continuous.stream.push(delta(`before ${first}`));
      continuous.stream.push(delta(`${last} after`));
      continuous.stream.finish(true);
      expect(continuous.events.map(({ payload }) => payload.text).join('')).toBe(
        'before [redacted] after',
      );

      const interrupted = capture();
      interrupted.stream.push(delta(`before ${first}`));
      interrupted.stream.pause();
      expect(interrupted.events).toEqual([delta('before '), delta('[redacted]')]);
      interrupted.stream.push(delta(`${last} after`, 'm2'));
      interrupted.stream.finish(true);
      expect(interrupted.events).toEqual([
        delta('before '),
        delta('[redacted]'),
        delta('[redacted] after', 'm2'),
      ]);
    },
  );

  it('keeps state for independent writers and text kinds through interleaving', () => {
    const { stream, events } = capture();
    stream.push(delta(sample.slice(0, 5)), 'main');
    stream.push(delta('unrelated', 'm2'), 'parallel');
    stream.push(delta(sample.slice(0, 10), 'r1', 'reasoning.delta'), 'main');
    stream.push(delta(sample.slice(5), 'm3'), 'main');
    stream.push(delta(sample.slice(10), 'r2', 'reasoning.delta'), 'main');
    stream.finish(true);
    expect(events).toEqual([
      delta('[redacted]'),
      delta('unrelated', 'm2'),
      delta('[redacted]', 'r1', 'reasoning.delta'),
      delta('[redacted]', 'm3'),
      delta('[redacted]', 'r2', 'reasoning.delta'),
    ]);
  });

  it('pauses at a message-ID change even without a tool event', () => {
    const { stream, events } = capture();
    stream.push(delta(sample.slice(0, 1)));
    stream.push(delta(sample.slice(1), 'm2'));
    expect(events).toEqual([delta('[redacted]'), delta('[redacted]', 'm2')]);
  });

  it('flushes natural endings, masks interrupted endings and forgets state at the boundary', () => {
    const prefix = sample.slice(0, 9);
    const { stream, events } = capture();
    stream.push(delta(prefix));
    stream.finish(true);
    stream.push(delta(prefix, 'm2'));
    stream.finish(false);
    stream.push(delta(sample.slice(9), 'm3'));
    stream.finish(true);
    expect(events).toEqual([
      delta(prefix),
      delta('[redacted]', 'm2'),
      delta(sample.slice(9), 'm3'),
    ]);
  });

  it('uses a secret registered before the next piece arrives', () => {
    const { stream, events, redactor } = capture();
    const next = 'another-test-fixture-text';
    stream.push(delta('earlier '));
    redactor.add(next);
    stream.push(delta(next.slice(0, 4)));
    stream.push(delta(next.slice(4)));
    stream.finish(true);
    expect(events.map(({ payload }) => payload.text).join('')).toBe('earlier [redacted]');
  });
});
