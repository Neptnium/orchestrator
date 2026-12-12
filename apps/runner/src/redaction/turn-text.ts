import { SecretStream, type EventBody, type SecretRedactor } from '@app/protocol';

/** A text delta after validation, ready for the runner's event pipeline. */
export type TextDelta = Extract<EventBody, { type: 'assistant.delta' | 'reasoning.delta' }>;

type Destination = Pick<TextDelta['payload'], 'turnId' | 'messageId'>;

interface Writer {
  stream: SecretStream;
  type: TextDelta['type'];
  destination: Destination;
}

/** Carries each logical writer's redaction state across timeline boundaries within a turn. */
export class TurnTextRedaction {
  private readonly writers = new Map<string, Writer>();
  private current: Writer | undefined;

  /**
   * Starts with no pending text.
   * @param redactor - The runner's live registry of secrets.
   * @param write - Enqueues an already redacted delta synchronously in event order.
   */
  constructor(
    private readonly redactor: SecretRedactor,
    private readonly write: (event: TextDelta) => void,
  ) {}

  /**
   * Redacts the next piece, preserving the previous message's position in the timeline.
   * @param event - The incoming delta.
   * @param writerId - Stable identity when a driver interleaves writers; otherwise one per text kind.
   */
  push(event: TextDelta, writerId = ''): void {
    const {
      type,
      payload: { messageId, turnId, text },
    } = event;
    const key = `${type}:${writerId}`;
    let writer = this.writers.get(key);
    if (writer !== this.current || messageId !== writer?.destination.messageId) this.pause();
    const destination = { turnId, messageId };
    if (writer === undefined) {
      writer = { type, stream: new SecretStream(this.redactor), destination };
      this.writers.set(key, writer);
    }
    writer.destination = destination;
    this.current = writer;
    this.output(writer, writer.stream.push(text));
  }

  /** Masks any pending prefix before the next timeline event, retaining the original for matching. */
  pause(): void {
    if (this.current !== undefined) this.output(this.current, this.current.stream.pause());
  }

  /**
   * Flushes or cuts the pending text and discards all raw state at the turn boundary.
   * @param complete - True only if the agent finished writing of its own accord.
   */
  finish(complete: boolean): void {
    for (const writer of this.writers.values()) {
      this.output(writer, complete ? writer.stream.end() : writer.stream.cut());
    }
    this.writers.clear();
    this.current = undefined;
  }

  private output({ type, destination }: Writer, text: string): void {
    if (text !== '') this.write({ type, payload: { ...destination, text } });
  }
}
