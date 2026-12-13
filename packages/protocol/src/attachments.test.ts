import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_DELETE_ERROR_CODES,
  ATTACHMENT_DELETE_HTTP_STATUS,
  ATTACHMENT_DOWNLOAD_ERROR_CODES,
  ATTACHMENT_DOWNLOAD_HTTP_STATUS,
  AttachmentDeleteErrorSchema,
  AttachmentDownloadErrorSchema,
  attachmentPath,
  AttachmentRefSchema,
  checkAttachmentDownload,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_PROMPT,
  MAX_PROMPT_ATTACHMENT_BYTES,
  MAX_STAGED_ATTACHMENT_BYTES,
  parseEventPayload,
  parseServerMessage,
  RUNNER_WS_PATH,
  runnerAttachmentPath,
  SecretRedactor,
  Sha256HexSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const ID2 = '3b4f6a1d-0000-4000-8000-000000000001';
const SHA = 'a'.repeat(32) + '0123456789abcdef'.repeat(2);
const ref = { id: ID2, name: 'trace.csv', mediaType: 'text/csv', size: 2048, sha256: SHA };

describe('attachment digests', () => {
  it.each([
    [SHA, true],
    ['0'.repeat(64), true],
    ['A'.repeat(64), false],
    ['a'.repeat(63), false],
    ['a'.repeat(65), false],
    ['g'.repeat(64), false],
    [`sha256:${'a'.repeat(64)}`, false],
    ['', false],
  ])('%j is a SHA-256 hex digest: %s', (value, valid) => {
    expect(Sha256HexSchema.safeParse(value).success).toBe(valid);
  });

  it('is optional on a reference, so references written before it still parse unchanged', () => {
    expect(AttachmentRefSchema.parse(ref)).toEqual(ref);
    const { sha256: _, ...older } = ref;
    expect(AttachmentRefSchema.parse(older)).toEqual(older);
    expect(AttachmentRefSchema.safeParse({ ...ref, sha256: 'x' }).success).toBe(false);
  });

  it('travels on prompt commands and user.message events', () => {
    const command = {
      kind: 'session.prompt',
      commandId: ID,
      sessionId: ID2,
      text: 'Plot this trace',
      attachments: [ref],
    };
    expect(parseServerMessage(JSON.stringify({ type: 'command', command }))).toEqual({
      type: 'command',
      command,
    });
    const message = { commandId: ID, text: 'Plot this trace', attachments: [ref] };
    expect(parseEventPayload('user.message', message)).toEqual(message);
  });

  it('is kept verbatim by event redaction', () => {
    const redactor = new SecretRedactor();
    redactor.add(SHA.slice(0, 20));
    const message = parseEventPayload('user.message', {
      commandId: ID,
      text: `look at ${SHA.slice(0, 20)}`,
      attachments: [ref],
    });
    const redacted = redactor.redactEventPayload('user.message', message);
    expect(redacted.attachments?.[0]?.sha256).toBe(SHA);
    expect(redacted.text).toBe('look at [redacted]');
  });
});

describe('attachment limits', () => {
  it('allow 10 files of 25 MiB per prompt', () => {
    expect(MAX_ATTACHMENTS_PER_PROMPT).toBe(10);
    expect(MAX_ATTACHMENT_BYTES).toBe(25 * 1024 * 1024);
    expect(MAX_PROMPT_ATTACHMENT_BYTES).toBe(250 * 1024 * 1024);
  });

  it('let a runner keep the files of a full prompt and as much again per session', () => {
    expect(MAX_STAGED_ATTACHMENT_BYTES).toBe(500 * 1024 * 1024);
  });
});

describe('runnerAttachmentPath', () => {
  it('builds the download path under the runner prefix, outside the WebSocket path', () => {
    const path = runnerAttachmentPath(ID, ID2);
    expect(path).toBe(`/api/runner/sessions/${ID}/attachments/${ID2}`);
    expect(path.startsWith(`${RUNNER_WS_PATH}/`)).toBe(true);
    expect(path).not.toBe(RUNNER_WS_PATH);
  });

  it.each([
    ['../x', ID2],
    [ID, '../../auth/me'],
    [ID, ''],
    ['', ID2],
    [ID, `${ID2}?token=x`],
  ])('refuses ids that are not UUIDs (%j, %j)', (sessionId, attachmentId) => {
    expect(() => runnerAttachmentPath(sessionId, attachmentId)).toThrow();
  });
});

describe('checkAttachmentDownload', () => {
  it.each([
    [{ size: 2048, sha256: SHA }, { size: 2048, sha256: SHA }, 'ok'],
    [{ size: 0, sha256: SHA }, { size: 0, sha256: SHA }, 'ok'],
    [{ size: 2048, sha256: SHA }, { size: 2047, sha256: SHA }, 'size_mismatch'],
    [{ size: 2048, sha256: SHA }, { size: 2049, sha256: 'b'.repeat(64) }, 'size_mismatch'],
    [{ size: 2048, sha256: SHA }, { size: 2048, sha256: 'b'.repeat(64) }, 'digest_mismatch'],
    [{ size: 2048, sha256: SHA }, { size: 2048, sha256: SHA.toUpperCase() }, 'digest_mismatch'],
    [{ size: 2048 }, { size: 2048, sha256: SHA }, 'no_digest'],
  ])('%j received as %j is %s', (expected, received, result) => {
    expect(checkAttachmentDownload(expected, received)).toBe(result);
  });
});

describe('attachment download errors', () => {
  it('map every code to an HTTP error status', () => {
    expect(Object.keys(ATTACHMENT_DOWNLOAD_HTTP_STATUS).sort()).toEqual(
      [...ATTACHMENT_DOWNLOAD_ERROR_CODES].sort(),
    );
    expect(ATTACHMENT_DOWNLOAD_HTTP_STATUS).toEqual({
      unauthorized: 401,
      token_superseded: 401,
      insufficient_scope: 403,
      not_found: 404,
      session_closed: 410,
      internal: 500,
    });
  });

  it('extend the API error body with the code', () => {
    const body = {
      statusCode: 404,
      error: 'Not Found',
      message: 'No such attachment',
      code: 'not_found',
    };
    expect(AttachmentDownloadErrorSchema.parse(body)).toEqual(body);
    expect(AttachmentDownloadErrorSchema.safeParse({ ...body, code: 'forbidden' }).success).toBe(
      false,
    );
  });
});

describe('attachment delete route', () => {
  it('builds the path of one attachment and refuses an id that is not a UUID', () => {
    expect(attachmentPath(ID2)).toBe(`/api/attachments/${ID2}`);
    expect(() => attachmentPath('../sessions')).toThrow();
  });

  it('maps every code to an HTTP error status', () => {
    expect(Object.keys(ATTACHMENT_DELETE_HTTP_STATUS).sort()).toEqual(
      [...ATTACHMENT_DELETE_ERROR_CODES].sort(),
    );
    expect(ATTACHMENT_DELETE_HTTP_STATUS).toEqual({ not_found: 404, in_use: 409 });
  });

  it('extends the API error body with the code', () => {
    const body = {
      statusCode: 409,
      error: 'Conflict',
      message: 'This file was sent in a prompt',
      code: 'in_use',
    };
    expect(AttachmentDeleteErrorSchema.parse(body)).toEqual(body);
    expect(AttachmentDeleteErrorSchema.safeParse({ ...body, code: 'session_closed' }).success).toBe(
      false,
    );
  });
});
