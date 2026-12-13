import type { Readable } from 'node:stream';
import { SandboxImageError } from './sandbox-provider.js';

const MAX_RECORD_LENGTH = 1024 * 1024;

/**
 * Reads Docker's newline-delimited progress output. A streaming error,
 * including an error in an HTTP 200 response, fails the operation.
 * @param stream - Docker response.
 * @param refusal - Safe refusal when Docker reports an error.
 * @param onOutput - Receives build output when supplied. Pull output is discarded.
 */
export async function readDockerImageProgress(
  stream: NodeJS.ReadableStream,
  refusal: string,
  onOutput?: (output: string) => void,
): Promise<void> {
  const input = stream as Readable;
  input.setEncoding('utf8');
  let pending = '';
  const readRecord = (record: string): void => {
    if (record.length > MAX_RECORD_LENGTH) throw new SandboxImageError(refusal);
    if (record.trim() === '') return;
    const event = JSON.parse(record) as {
      stream?: unknown;
      error?: unknown;
      errorDetail?: { message?: unknown };
    };
    if (event.errorDetail !== undefined || event.error !== undefined) {
      const detail = event.errorDetail?.message ?? event.error;
      if (typeof detail === 'string') onOutput?.(`\n${detail}\n`);
      throw new SandboxImageError(refusal);
    }
    if (typeof event.stream === 'string') onOutput?.(event.stream);
  };
  try {
    for await (const chunk of input) {
      const records = (pending + String(chunk)).split('\n');
      pending = records.pop() ?? '';
      for (const record of records) readRecord(record);
      if (pending.length > MAX_RECORD_LENGTH) throw new SandboxImageError(refusal);
    }
    readRecord(pending);
  } catch {
    throw new SandboxImageError(refusal);
  } finally {
    input.destroy();
  }
}
