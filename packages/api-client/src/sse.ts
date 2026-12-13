import { ApiClientError } from './errors.js';

interface SseFrame {
  event: string;
  id?: string;
  data?: string;
  retry?: number;
}

/**
 * Reads SSE frames with UTF-8 decoding across chunks and the three SSE line endings.
 * @param body - The response's byte stream.
 * @param signal - The subscription's abort signal.
 * @returns Complete frames and retry instructions.
 */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let skipLf = false;
  let frame: SseFrame = { event: 'message' };
  let data: string[] = [];
  try {
    for (;;) {
      const result = await reader.read().catch(() => {
        signal?.throwIfAborted();
        throw new ApiClientError('network', 'The event stream was interrupted.');
      });
      if (result.done) return;
      buffer += decoder.decode(result.value, { stream: true });
      let start = 0;
      for (let index = 0; index < buffer.length; index += 1) {
        const character = buffer[index];
        if (skipLf) {
          skipLf = false;
          if (character === '\n') {
            start = index + 1;
            continue;
          }
        }
        if (character !== '\r' && character !== '\n') continue;
        const line = buffer.slice(start, index);
        start = index + 1;
        skipLf = character === '\r';
        if (line === '') {
          if (data.length > 0) frame.data = data.join('\n');
          if (frame.data !== undefined || frame.retry !== undefined) yield frame;
          frame = { event: 'message' };
          data = [];
          continue;
        }
        if (line.startsWith(':')) continue;
        const separator = line.indexOf(':');
        const field = separator < 0 ? line : line.slice(0, separator);
        const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
        switch (field) {
          case 'event':
            frame.event = value;
            break;
          case 'data':
            data.push(value);
            break;
          case 'id':
            if (!value.includes('\0')) frame.id = value;
            break;
          case 'retry':
            if (/^\d+$/.test(value)) frame.retry = Number(value);
            break;
        }
      }
      buffer = buffer.slice(start);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
