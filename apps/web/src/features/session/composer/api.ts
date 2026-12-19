import {
  ApiErrorSchema,
  attachmentPath,
  AttachmentRefSchema,
  CommandAcceptedSchema,
  EditQueuedPromptRequestSchema,
  EventsPageSchema,
  ReorderQueuedPromptsRequestSchema,
  MAX_ATTACHMENT_NAME_LENGTH,
  MediaTypeSchema,
  parseSessionEvent,
  PromptRequestSchema,
  SessionConfigRequestSchema,
  type AttachmentRef,
  type CommandAccepted,
  type SessionConfigRequest,
  type SessionEvent,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid } from '../../../lib/http';

/*
 * Composer routes of the REST API (docs/protocol.md, "Composer"): settings of
 * a running session, cancelling a queued prompt, prompts with attachments,
 * the attachment upload and the deletion of an unsent attachment. Responses
 * are validated with the protocol schemas.
 */

/** Path of the attachment upload route. */
export const ATTACHMENT_UPLOAD_PATH = '/api/attachments';

/** Header carrying the URL-encoded file name of an upload. */
export const ATTACHMENT_NAME_HEADER = 'X-Attachment-Name';

/** Media type sent for a file the browser cannot type. */
const UNKNOWN_MEDIA_TYPE = 'application/octet-stream';

/**
 * Builds the path of a session sub-resource.
 *
 * @param sessionId - Session id.
 * @param suffix - Path after the session id, starting with `/`.
 * @returns The path.
 */
function sessionPath(sessionId: string, suffix: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

/**
 * `POST /api/sessions/:id/config`: changes the model, effort or approval mode
 * of a running session (`session.configure`). The change shows once the
 * runner writes `session.configured`.
 *
 * @param sessionId - Session id.
 * @param change - The settings to change; absent fields keep their value,
 *   `null` resets model or effort to the default.
 * @returns The id of the queued command, echoed by `session.configured`.
 * @throws ZodError when the change is empty; ApiRequestError when the request fails.
 */
export function configureSession(
  sessionId: string,
  change: SessionConfigRequest,
): Promise<CommandAccepted> {
  const body = SessionConfigRequestSchema.parse(change);
  return apiJson('POST', sessionPath(sessionId, '/config'), CommandAcceptedSchema, body);
}

/**
 * `DELETE /api/sessions/:id/prompts/:commandId`: drops a queued prompt
 * (`session.cancel_prompt`). The runner answers with `prompt.cancelled`.
 *
 * @param sessionId - Session id.
 * @param commandId - Command id of the prompt (as in its `user.message`).
 * @returns The id of the cancel command.
 * @throws ApiRequestError with status 409 when the prompt already started.
 */
export function cancelQueuedPrompt(sessionId: string, commandId: string): Promise<CommandAccepted> {
  const path = sessionPath(sessionId, `/prompts/${encodeURIComponent(commandId)}`);
  return apiJson('DELETE', path, CommandAcceptedSchema);
}

/**
 * Edits a prompt, keeping the files currently attached to it.
 * @param sessionId - Session containing the prompt.
 * @param commandId - Original prompt command id.
 * @param text - New text.
 * @returns The id of the applied edit.
 */
export function editQueuedPrompt(
  sessionId: string,
  commandId: string,
  text: string,
): Promise<CommandAccepted> {
  const path = sessionPath(sessionId, `/prompts/${encodeURIComponent(commandId)}`);
  return apiJson(
    'PATCH',
    path,
    CommandAcceptedSchema,
    EditQueuedPromptRequestSchema.parse({ text }),
  );
}

/**
 * Sends the complete order of waiting prompts.
 * @param sessionId - Session containing the queue.
 * @param promptCommandIds - Prompt ids in the requested order.
 * @returns The id of the applied reorder.
 */
export function reorderQueuedPrompts(
  sessionId: string,
  promptCommandIds: readonly string[],
): Promise<CommandAccepted> {
  const body = ReorderQueuedPromptsRequestSchema.parse({ promptCommandIds });
  return apiJson('PUT', sessionPath(sessionId, '/prompts/order'), CommandAcceptedSchema, body);
}

/**
 * Refills the queue fold with events the live stream may not have received yet.
 * @param sessionId - Session containing the queue.
 * @param after - Most recent known event sequence.
 * @returns The events after that sequence, including all pages.
 */
export async function fetchQueueEvents(sessionId: string, after: number): Promise<SessionEvent[]> {
  const events: SessionEvent[] = [];
  let page;
  do {
    page = await apiJson('GET', sessionPath(sessionId, `/events?after=${after}`), EventsPageSchema);
    events.push(...page.events.map(parseSessionEvent));
    after = page.nextAfter;
  } while (page.hasMore);
  return events;
}

/**
 * `POST /api/sessions/:id/prompts`: queues a prompt, with the ids of files
 * uploaded before. The body names `attachmentIds` only when there are some,
 * so a server that predates attachments still accepts plain prompts.
 *
 * @param sessionId - Session id.
 * @param text - Prompt text.
 * @param attachmentIds - Uploaded attachment ids, in display order.
 * @returns The id of the queued command (echoed by `user.message`).
 * @throws ZodError when the prompt is invalid; ApiRequestError when the request fails.
 */
export function sendComposedPrompt(
  sessionId: string,
  text: string,
  attachmentIds: readonly string[],
): Promise<CommandAccepted> {
  const parsed = PromptRequestSchema.parse({ text, attachmentIds });
  const body = parsed.attachmentIds.length === 0 ? { text: parsed.text } : parsed;
  return apiJson('POST', sessionPath(sessionId, '/prompts'), CommandAcceptedSchema, body);
}

/**
 * Media type to send for a file: the browser's, lowercased and without
 * parameters, or `application/octet-stream` when it has none or one the
 * server would refuse (it checks `MediaTypeSchema` and answers 415).
 *
 * @param type - `File.type`.
 * @returns The `Content-Type` value.
 */
export function uploadMediaType(type: string): string {
  const bare = MediaTypeSchema.safeParse(type.split(';')[0]?.trim().toLowerCase());
  return bare.success ? bare.data : UNKNOWN_MEDIA_TYPE;
}

/** Name sent for a file without a usable one. */
const UNNAMED_ATTACHMENT = 'attachment';

/** Longest extension kept when a name is shortened, in characters. */
const MAX_KEPT_EXTENSION = 16;

/**
 * File name to send: what the server's `AttachmentRefSchema` accepts (it
 * answers 400 otherwise): no control or path characters, trimmed, not empty,
 * at most `MAX_ATTACHMENT_NAME_LENGTH` characters, shortened before the
 * extension.
 *
 * @param name - `File.name`.
 * @returns The name.
 */
export function uploadFileName(name: string): string {
  const clean = name
    .replace(/\p{Cc}/gu, '')
    .replace(/[/\\]/g, '_')
    .trim();
  if (clean === '') return UNNAMED_ATTACHMENT;
  if (clean.length <= MAX_ATTACHMENT_NAME_LENGTH) return clean;
  const dot = clean.lastIndexOf('.');
  const extension = dot > 0 && clean.length - dot <= MAX_KEPT_EXTENSION ? clean.slice(dot) : '';
  // By code points, so a character outside the BMP is never cut in half.
  const base = Array.from(clean.slice(0, clean.length - extension.length));
  while (base.join('').length + extension.length > MAX_ATTACHMENT_NAME_LENGTH) base.pop();
  return `${base.join('').trimEnd()}${extension}`;
}

/** Options of {@link uploadAttachment}. */
export interface UploadOptions {
  /** Called with the share of bytes sent, from 0 to 1. */
  onProgress?: (fraction: number) => void;
  /** Aborts the upload; the promise then rejects with an `AbortError`. */
  signal?: AbortSignal;
}

/**
 * Message of a failed upload: the API error's message, else the status.
 *
 * @param xhr - The finished request.
 * @returns The message.
 */
function uploadErrorMessage(xhr: XMLHttpRequest): string {
  try {
    const parsed = ApiErrorSchema.safeParse(JSON.parse(xhr.responseText));
    if (parsed.success && parsed.data.message !== '') return parsed.data.message;
  } catch {
    // Not JSON (proxy error page, empty body): fall back to the status.
  }
  return xhr.status === 413
    ? 'The file is too large for the server.'
    : `${xhr.status} ${xhr.statusText}`.trim();
}

/**
 * `POST /api/attachments`: uploads a file's bytes for a later prompt.
 *
 * @remarks
 * Uses `XMLHttpRequest` rather than `fetch`, which cannot report upload
 * progress. The name travels URL-encoded in {@link ATTACHMENT_NAME_HEADER};
 * the server normalizes name and media type and returns the reference.
 *
 * @param file - The file.
 * @param options - Progress callback and abort signal.
 * @returns The reference the server stored.
 * @throws ApiRequestError when the server refuses the file or cannot be
 *   reached; DOMException `AbortError` when aborted.
 */
export function uploadAttachment(file: File, options: UploadOptions = {}): Promise<AttachmentRef> {
  const { onProgress, signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new DOMException('Upload aborted', 'AbortError'));
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = (): void => {
      xhr.abort();
    };
    const finish = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    xhr.open('POST', ATTACHMENT_UPLOAD_PATH);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('Content-Type', uploadMediaType(file.type));
    xhr.setRequestHeader(ATTACHMENT_NAME_HEADER, encodeURIComponent(uploadFileName(file.name)));
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
    });
    xhr.addEventListener('load', () => {
      finish();
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new ApiRequestError(uploadErrorMessage(xhr), xhr.status));
        return;
      }
      try {
        resolve(AttachmentRefSchema.parse(JSON.parse(xhr.responseText)));
      } catch (error) {
        console.error(
          `Response of POST ${ATTACHMENT_UPLOAD_PATH} does not match the protocol`,
          error,
        );
        reject(new ApiRequestError(`Unexpected response from POST ${ATTACHMENT_UPLOAD_PATH}`, 0));
      }
    });
    xhr.addEventListener('error', () => {
      finish();
      reject(new ApiRequestError('Cannot reach the server. Check your connection.', 0));
    });
    xhr.addEventListener('abort', () => {
      finish();
      reject(new DOMException('Upload aborted', 'AbortError'));
    });
    signal?.addEventListener('abort', onAbort);
    xhr.send(file);
  });
}

/**
 * `DELETE /api/attachments/:id`: deletes an uploaded file no prompt named,
 * with its bytes (docs/protocol.md, "Attachments").
 *
 * @param attachmentId - Id of the file's reference.
 * @returns Resolves once the server deleted it (204).
 * @throws ApiRequestError with status 404 when it is already gone, 409 when
 *   a prompt named it.
 */
export function deleteAttachment(attachmentId: string): Promise<void> {
  return apiVoid('DELETE', attachmentPath(attachmentId));
}
