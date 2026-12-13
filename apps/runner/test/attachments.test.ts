import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS,
  MAX_CONCURRENT_ATTACHMENT_DOWNLOADS,
  runnerAttachmentPath,
  type AttachmentRef,
} from '@app/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDriver } from '../src/drivers/registry.js';
import { sessionsRoot } from '../src/store/session-store.js';
import { Harness, permissionCommand, promptCommand, TOKEN, waitFor } from './helpers.js';

const bytes = Buffer.from([0x4f, 0x80, 0x00, 0xff, 0x0a]);
let harness: Harness;
let sessionId: string;
let ref: AttachmentRef;

beforeEach(async () => {
  harness = await Harness.create({ pathPrefix: '/runner-proxy' });
  sessionId = randomUUID();
  ref = {
    id: randomUUID(),
    name: 'sample binary.bin',
    mediaType: 'application/octet-stream',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
});

afterEach(async () => harness.cleanup());

function sendPrompt(attachments = [ref]) {
  const prompt = { ...promptCommand(sessionId, 'Read this file'), attachments };
  harness.server.sendCommand(prompt);
  return prompt;
}

const sessionDir = () => join(sessionsRoot(harness.dataDir), sessionId);
const stagingDir = () => join(sessionDir(), 'attachments');

/** Names in the session's staging directory, none when it does not exist. */
async function stagedFiles(): Promise<string[]> {
  return (await readdir(stagingDir()).catch(() => [])).sort();
}

/** Runs a prompt with attachments to its end, denying the fake agent's permission request. */
async function completePrompt(n: number, attachments = [ref]) {
  sendPrompt(attachments);
  const request = await harness.nth(sessionId, 'permission.requested', n);
  harness.server.sendCommand(permissionCommand(sessionId, request.payload.requestId, 'deny'));
  expect((await harness.nth(sessionId, 'turn.completed', n)).payload.stopReason).toBe('end_turn');
}

it('advertises delivery and gives the fake agent the verified bytes outside the workspace', async () => {
  await harness.startRunner({ driverFactory: createDriver });
  await harness.attach(sessionId);
  expect(harness.storage.hellos[0]?.capabilities).toContain('prompt.attachments');
  let download: { authorized: boolean; path: string | undefined } | undefined;
  harness.storage.attachmentHandler = (request, response) => {
    download = {
      authorized: request.headers.authorization === `Bearer ${TOKEN}`,
      path: request.url,
    };
    response.setHeader('content-length', bytes.length);
    response.write(bytes.subarray(0, 2));
    response.end(bytes.subarray(2));
  };
  const prompt = sendPrompt();
  const message = await harness.nth(sessionId, 'user.message');
  const started = await harness.nth(sessionId, 'turn.started');
  expect(message.payload.attachments).toEqual([ref]);
  expect(started.seq).toBeGreaterThan(message.seq);
  expect(harness.storage.commands.get(prompt.commandId)?.status).toBe('acked');
  expect((await harness.nth(sessionId, 'assistant.delta')).payload).toMatchObject({
    turnId: started.payload.turnId,
    text: `Read attachment ${ref.name} (${ref.size} bytes, SHA-256 ${ref.sha256})`,
  });
  expect(download).toEqual({
    authorized: true,
    path: `/runner-proxy${runnerAttachmentPath(sessionId, ref.id)}`,
  });
  expect(await stagedFiles()).toEqual([ref.id]);
  expect(await readFile(join(stagingDir(), ref.id))).toEqual(bytes);
  const request = await harness.nth(sessionId, 'permission.requested');
  harness.server.sendCommand(permissionCommand(sessionId, request.payload.requestId, 'deny'));
  expect((await harness.nth(sessionId, 'turn.completed')).payload.stopReason).toBe('end_turn');
});

it('stages images and PDFs with extensions derived from their media types', async () => {
  await harness.startRunner();
  await harness.attach(sessionId);
  harness.storage.attachmentHandler = (_request, response) => {
    response.end(bytes);
  };
  const mediaTypes = [
    ['image/png', '.png'],
    ['image/jpeg', '.jpg'],
    ['image/jpg', '.jpg'],
    ['image/gif', '.gif'],
    ['image/webp', '.webp'],
    ['application/pdf', '.pdf'],
    ['application/octet-stream', ''],
  ] as const;
  const attachments = mediaTypes.map(([mediaType]) => ({
    ...ref,
    id: randomUUID(),
    name: 'upload.txt',
    mediaType,
  }));
  sendPrompt(attachments);
  await harness.nth(sessionId, 'assistant.delta');
  expect(await stagedFiles()).toEqual(
    attachments.map(({ id }, index) => `${id}${mediaTypes[index]![1]}`).sort(),
  );
});

it.each([
  ['checksum mismatch', 200, Buffer.alloc(bytes.length), MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS],
  ['too large', 200, Buffer.concat([bytes, Buffer.from([0])]), MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS],
  ['server error', 500, Buffer.from('unavailable'), MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS],
  ['not found', 404, Buffer.from('not found'), 1],
] as const)('ends the turn without the driver after %s', async (_name, status, body, attempts) => {
  await harness.startRunner();
  await harness.attach(sessionId);
  expect(harness.storage.hellos[0]?.capabilities).not.toContain('prompt.attachments');
  let requests = 0;
  harness.storage.attachmentHandler = (_request, response) => {
    requests += 1;
    response.writeHead(status);
    response.write(body);
    response.end();
  };
  sendPrompt();
  const started = await harness.nth(sessionId, 'turn.started');
  const error = await harness.nth(sessionId, 'agent.error');
  expect(error.payload).toMatchObject({
    turnId: started.payload.turnId,
    code: 'attachment_unavailable',
    fatal: false,
  });
  expect(error.payload.message).toContain(ref.name);
  expect((await harness.nth(sessionId, 'turn.completed')).payload.stopReason).toBe('error');
  expect(harness.storage.ofType(sessionId, 'assistant.delta')).toEqual([]);
  expect(await stagedFiles()).toEqual([]);
  expect(requests).toBe(attempts);
});

it.each([401, 404, 410])('treats %i as final when the error body is broken', async (status) => {
  await harness.startRunner();
  await harness.attach(sessionId);
  const body = new ReadableStream({
    start(controller) {
      controller.error(new Error('Truncated error response'));
    },
  });
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status }));
  try {
    sendPrompt();
    expect((await harness.nth(sessionId, 'agent.error')).payload.code).toBe(
      'attachment_unavailable',
    );
    expect((await harness.nth(sessionId, 'turn.completed')).payload.stopReason).toBe('error');
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
  }
});

it('cancels downloads and queued files without blocking the next turn', async () => {
  await harness.startRunner();
  await harness.attach(sessionId);
  let requests = 0;
  harness.storage.attachmentHandler = () => {
    requests += 1;
  };
  sendPrompt(Array.from({ length: 5 }, () => ({ ...ref, id: randomUUID() })));
  await waitFor(() => requests >= MAX_CONCURRENT_ATTACHMENT_DOWNLOADS, 'download slots occupied');
  harness.server.sendCommand({ commandId: randomUUID(), sessionId, kind: 'session.cancel' });
  expect((await harness.nth(sessionId, 'turn.completed')).payload.stopReason).toBe('cancelled');
  expect(requests).toBe(MAX_CONCURRENT_ATTACHMENT_DOWNLOADS);
  expect(await stagedFiles()).toEqual([]);
  expect(harness.storage.ofType(sessionId, 'agent.error')).toEqual([]);

  harness.storage.attachmentHandler = (_request, response) => {
    response.end(bytes);
  };
  sendPrompt();
  const request = await harness.nth(sessionId, 'permission.requested');
  harness.server.sendCommand(permissionCommand(sessionId, request.payload.requestId, 'deny'));
  expect((await harness.nth(sessionId, 'turn.completed', 2)).payload.stopReason).toBe('end_turn');
});

it('reuses the verified file of an attachment named again in the session', async () => {
  await harness.startRunner();
  await harness.attach(sessionId);
  let requests = 0;
  harness.storage.attachmentHandler = (_request, response) => {
    requests += 1;
    response.end(bytes);
  };
  await completePrompt(1);
  await completePrompt(2);
  expect(requests).toBe(1);
  // Both turns read the verified bytes.
  const read = `Read attachment ${ref.name} (${ref.size} bytes, SHA-256 ${ref.sha256})`;
  expect(
    harness.storage
      .ofType(sessionId, 'assistant.delta')
      .filter(({ payload }) => payload.text === read),
  ).toHaveLength(2);

  // The agent changed the local copy (same size): the next prompt downloads it again.
  await writeFile(join(stagingDir(), ref.id), Buffer.alloc(bytes.length));
  await completePrompt(3);
  expect(requests).toBe(2);
  expect(await readFile(join(stagingDir(), ref.id))).toEqual(bytes);
});

it('removes partial files and older per-prompt directories at start, and reuses verified files', async () => {
  const first = await harness.startRunner();
  await harness.attach(sessionId);
  let requests = 0;
  harness.storage.attachmentHandler = (_request, response) => {
    requests += 1;
    response.end(bytes);
  };
  await completePrompt(1);
  await harness.stopRunner(first);
  // What a crash leaves: a file written halfway, and a directory of an older runner.
  await writeFile(join(stagingDir(), `.partial-${randomUUID()}`), bytes.subarray(0, 2));
  await mkdir(join(sessionDir(), 'attachments-x1Y2z3'));
  await writeFile(join(sessionDir(), 'attachments-x1Y2z3', `0-${ref.id}`), bytes.subarray(0, 2));

  await harness.startRunner();
  expect(await stagedFiles()).toEqual([ref.id]);
  expect((await readdir(sessionDir())).filter((name) => name.startsWith('attachments'))).toEqual([
    'attachments',
  ]);
  await completePrompt(2);
  expect(requests).toBe(1);
});
