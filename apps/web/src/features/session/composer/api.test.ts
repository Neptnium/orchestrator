import { AttachmentRefSchema } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureId, uploadedAttachment } from '../../../../test/fixtures/v2';
import { ApiRequestError } from '../../../lib/http';
import {
  ATTACHMENT_NAME_HEADER,
  configureSession,
  sendComposedPrompt,
  uploadAttachment,
  uploadFileName,
  uploadMediaType,
} from './api';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A stand-in `XMLHttpRequest`: records the request, the test answers it. */
class FakeXhr extends EventTarget {
  readonly upload = new EventTarget();
  readonly headers: Record<string, string> = {};
  method = '';
  url = '';
  body: unknown = null;
  status = 0;
  statusText = '';
  responseText = '';
  withCredentials = false;
  aborted = false;

  /** Every request created, in order. */
  static readonly created: FakeXhr[] = [];

  constructor() {
    super();
    FakeXhr.created.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  send(body: unknown): void {
    this.body = body;
  }

  abort(): void {
    this.aborted = true;
    this.dispatchEvent(new Event('abort'));
  }

  /** Answers the request. */
  answer(status: number, body: unknown, statusText = ''): void {
    this.status = status;
    this.statusText = statusText;
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body);
    this.dispatchEvent(new Event('load'));
  }
}

/**
 * The last request the stand-in `XMLHttpRequest` received.
 *
 * @returns The request.
 */
function lastXhr(): FakeXhr {
  const last = FakeXhr.created.at(-1);
  if (last === undefined) throw new Error('No request');
  return last;
}

/**
 * A progress event of the upload.
 *
 * @param loaded - Bytes sent.
 * @param total - Bytes to send.
 * @returns The event.
 */
function progressEvent(loaded: number, total: number): Event {
  return Object.assign(new Event('progress'), { lengthComputable: true, loaded, total });
}

describe('attachment upload', () => {
  it('posts the bytes with the media type and encoded name, and reports progress', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const onProgress = vi.fn();
    const file = new File(['données'], 'relevé été.gpx', { type: 'Application/GPX+XML' });
    const done = uploadAttachment(file, { onProgress });
    const xhr = lastXhr();
    expect([xhr.method, xhr.url, xhr.body]).toEqual(['POST', '/api/attachments', file]);
    expect(xhr.headers['Content-Type']).toBe('application/gpx+xml');
    expect(xhr.headers[ATTACHMENT_NAME_HEADER]).toBe('relev%C3%A9%20%C3%A9t%C3%A9.gpx');
    xhr.upload.dispatchEvent(progressEvent(5, 10));
    expect(onProgress).toHaveBeenCalledWith(0.5);
    xhr.answer(201, uploadedAttachment);
    await expect(done).resolves.toEqual(uploadedAttachment);
  });

  it("rejects with the server's message, or the status", async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const refused = uploadAttachment(new File(['x'], 'a.txt'));
    lastXhr().answer(400, { statusCode: 400, error: 'Bad Request', message: 'Invalid file name' });
    await expect(refused).rejects.toEqual(new ApiRequestError('Invalid file name', 400));
    const tooLarge = uploadAttachment(new File(['x'], 'a.txt'));
    lastXhr().answer(413, '<html>nginx</html>', 'Payload Too Large');
    await expect(tooLarge).rejects.toMatchObject({ status: 413 });
    const offline = uploadAttachment(new File(['x'], 'a.txt'));
    lastXhr().dispatchEvent(new Event('error'));
    await expect(offline).rejects.toMatchObject({ status: 0 });
    const invalid = uploadAttachment(new File(['x'], 'a.txt'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    lastXhr().answer(201, { id: 'not-a-reference' });
    await expect(invalid).rejects.toMatchObject({ status: 0 });
  });

  it('aborts with the signal', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const controller = new AbortController();
    const upload = uploadAttachment(new File(['x'], 'a.txt'), { signal: controller.signal });
    controller.abort();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    expect(lastXhr().aborted).toBe(true);
  });

  it('types files the browser cannot type as octet-stream', () => {
    expect(uploadMediaType('')).toBe('application/octet-stream');
    expect(uploadMediaType('text/plain; charset=utf-8')).toBe('text/plain');
    // The server refuses a type MediaTypeSchema rejects (415).
    expect(uploadMediaType('Text/X Weird')).toBe('application/octet-stream');
    expect(uploadMediaType('image/svg+xml')).toBe('image/svg+xml');
  });

  it('names files the way the server accepts them', () => {
    expect(uploadFileName('relevé été.gpx')).toBe('relevé été.gpx');
    expect(uploadFileName('  ')).toBe('attachment');
    expect(uploadFileName('a\u0007b\nc.txt')).toBe('abc.txt');
    const long = uploadFileName(`${'x'.repeat(300)}.gpx`);
    expect(long).toHaveLength(255);
    expect(long.endsWith('.gpx')).toBe(true);
    AttachmentRefSchema.shape.name.parse(long);
  });
});

describe('composer requests', () => {
  it('sends attachment ids only when there are some, and refuses an empty change', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', (_input: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return Promise.resolve(
        new Response(JSON.stringify({ commandId: fixtureId(4, 1) }), { status: 202 }),
      );
    });
    await sendComposedPrompt(fixtureId(2, 1), '  Bonjour  ', []);
    await sendComposedPrompt(fixtureId(2, 1), 'Avec fichier', [fixtureId(6, 1)]);
    await configureSession(fixtureId(2, 1), { effort: null });
    expect(bodies).toEqual([
      { text: 'Bonjour' },
      { text: 'Avec fichier', attachmentIds: [fixtureId(6, 1)] },
      { effort: null },
    ]);
    expect(() => configureSession(fixtureId(2, 1), {})).toThrow('Nothing to change');
  });
});
