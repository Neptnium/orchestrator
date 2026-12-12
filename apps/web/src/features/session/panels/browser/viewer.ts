import {
  BROWSER_FRAME_MEDIA_TYPES,
  BrowserViewerMessageSchema,
  decodeBrowserFrame,
  type BrowserErrorCode,
  type BrowserFrame,
  type BrowserFrameMeta,
} from '@app/protocol';
import { openBrowserViewer } from './api';

/** Display properties of the current picture, without the image bytes. */
export type BrowserPicture = Pick<BrowserFrameMeta, 'title' | 'url' | 'viewport'>;

/** Connection and picture state emitted by the viewer. */
export type BrowserViewerState =
  | { kind: 'connecting' | 'ready' }
  | { kind: 'live'; picture: BrowserPicture }
  | {
      kind: 'error';
      code: BrowserErrorCode | 'connection';
      message: string;
      retrying: boolean;
    };

const RETRYABLE_CODES = new Set<BrowserErrorCode | 'connection'>([
  'connection',
  'runner_unavailable',
  'timeout',
  'busy',
]);
const CONNECT_TIMEOUT_MS = 20_000;

/**
 * Paints a single image. The bitmap API decodes asynchronously in parallel
 * with the UI. Older browsers decode through an image whose URL is revoked
 * on every exit path, including cancellation.
 *
 * @param blob - The validated frame's image.
 * @param signal - Aborted when the stream or canvas is replaced.
 * @param draw - Synchronously presents the decoded image.
 */
async function decodePicture(
  blob: Blob,
  signal: AbortSignal,
  draw: (image: ImageBitmap | HTMLImageElement) => void,
): Promise<void> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    try {
      if (!signal.aborted) draw(bitmap);
    } finally {
      bitmap.close();
    }
    return;
  }
  const image = new Image();
  const url = URL.createObjectURL(blob);
  const release = () => {
    URL.revokeObjectURL(url);
    image.removeAttribute('src');
  };
  signal.addEventListener('abort', release, { once: true });
  try {
    image.src = url;
    await image.decode();
    if (!signal.aborted) draw(image);
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}

/**
 * Watches one session while its Browser tab and document are visible.
 *
 * @param sessionId - Session that owns the browser.
 * @param canvas - Canvas cleared on disconnect, stream replacement and disposal.
 * @param showPicture - True while the event log describes an open browser.
 * @param onState - Reports connection state and metadata of drawn frames only.
 * @returns A disposer for the socket, timers and pending drawing work.
 */
export function watchBrowser(
  sessionId: string,
  canvas: HTMLCanvasElement,
  showPicture: boolean,
  onState: (state: BrowserViewerState) => void,
): () => void {
  let stopped = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 500;
  let socket: WebSocket | undefined;
  let drawing = false;
  let pendingFrame: BrowserFrame | undefined;
  let streamId: string | null = null;
  let lastSeq = 0;
  let frameLifetime = new AbortController();

  function clearPicture(): void {
    pendingFrame = undefined;
    frameLifetime.abort();
    frameLifetime = new AbortController();
    canvas.width = 0;
    canvas.height = 0;
    streamId = null;
    lastSeq = 0;
  }

  function disconnect(): void {
    clearTimeout(connectTimer);
    const previous = socket;
    socket = undefined;
    if (previous !== undefined) {
      previous.onmessage = null;
      previous.onclose = null;
      previous.close();
    }
    clearPicture();
  }

  function fail(code: BrowserErrorCode | 'connection', message: string): void {
    disconnect();
    if (stopped || document.hidden) return;
    const retrying = RETRYABLE_CODES.has(code);
    onState({ kind: 'error', code, message, retrying });
    if (retrying) {
      retryTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 15_000);
    }
  }

  function isCurrent({ meta }: BrowserFrame): boolean {
    return meta.sessionId === sessionId && meta.streamId === streamId && meta.seq > lastSeq;
  }

  function receiveFrame(bytes: ArrayBuffer): void {
    if (!showPicture || streamId === null) return;
    let frame: BrowserFrame;
    try {
      frame = decodeBrowserFrame(new Uint8Array(bytes));
    } catch {
      // Unrecognized frame versions and malformed data are dropped.
      return;
    }
    if (!isCurrent(frame)) return;
    if (drawing) {
      // A quiet page may send no further frames. Keep just the newest one.
      if (pendingFrame === undefined || frame.meta.seq > pendingFrame.meta.seq) {
        pendingFrame = frame;
      }
    } else {
      void paint(frame);
    }
  }

  async function paint(frame: BrowserFrame): Promise<void> {
    if (document.hidden || !isCurrent(frame)) return;
    const { meta, image } = frame;
    drawing = true;
    try {
      const context = canvas.getContext('2d');
      if (context === null) return;
      const signal = frameLifetime.signal;
      const blob = new Blob([new Uint8Array(image)], {
        type: BROWSER_FRAME_MEDIA_TYPES[meta.format],
      });
      await decodePicture(blob, signal, (picture) => {
        if (document.hidden) return;
        const width = picture.width;
        const height = picture.height;
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        context.clearRect(0, 0, width, height);
        context.drawImage(picture, 0, 0);
        lastSeq = meta.seq;
        onState({
          kind: 'live',
          picture: { title: meta.title, url: meta.url, viewport: meta.viewport },
        });
      });
    } catch {
      // A failed image decode leaves the current picture in place.
    } finally {
      drawing = false;
      const next = pendingFrame;
      pendingFrame = undefined;
      if (next !== undefined) void paint(next);
    }
  }

  function receiveText(data: string): void {
    try {
      const message = BrowserViewerMessageSchema.parse(JSON.parse(data));
      if (message.type === 'error') {
        fail(message.code, message.message);
      } else if (message.sessionId === sessionId && message.streamId !== streamId) {
        clearTimeout(connectTimer);
        retryDelay = 500;
        clearPicture();
        streamId = message.streamId;
        onState({ kind: 'ready' });
      }
    } catch {
      // The next supported text frame can still establish the stream.
    }
  }

  function connect(): void {
    if (stopped || document.hidden) return;
    const unavailable = () => {
      fail('connection', 'Could not connect to the live browser.');
    };
    try {
      const connection = openBrowserViewer(sessionId);
      socket = connection;
      connection.onclose = unavailable;
      connection.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (document.hidden) return;
        if (typeof data === 'string') receiveText(data);
        else if (data instanceof ArrayBuffer) receiveFrame(data);
      };
      connectTimer = setTimeout(unavailable, CONNECT_TIMEOUT_MS);
    } catch {
      unavailable();
    }
  }

  onState({ kind: 'connecting' });
  connect();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    disconnect();
  };
}
